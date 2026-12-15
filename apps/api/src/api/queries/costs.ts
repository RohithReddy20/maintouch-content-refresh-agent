/**
 * Cost ledger breakdowns (Runs & Reliability console): one GROUP BY over llm_cost_ledger per request.
 * - purpose: llm_cost_ledger.purpose
 * - page:    refresh_run_id → refresh_runs.page_id → pages (rows without a run = workspace-level work: brand, AEO)
 * - prompt:  aeo_probe_run_id → aeo_probe_runs.prompt_id → aeo_prompts.text (rows without a probe = non-AEO work)
 * - run:     refresh_run_id (+ page path, run state)
 * Token columns include cache read/write; `estimatedUsd` vs `reportedUsd` split by cost_is_estimate.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { aeoProbeRuns, aeoPrompts, llmCostLedger, pages, refreshRuns } from "../../db/schema.js";
import { usd } from "../serialize.js";
import { getCallLimit } from "../../llm/call-limit.js";

export const COST_GROUPS = ["purpose", "page", "prompt", "run"] as const;
export type CostGroupBy = (typeof COST_GROUPS)[number];

const L = llmCostLedger;

const aggregates = {
  calls: sql<number>`count(*)::int`,
  failedCalls: sql<number>`count(*) filter (where not ${L.success})::int`,
  zeroTokenCalls: sql<number>`count(*) filter (where ${L.inputTokens} = 0 and ${L.outputTokens} = 0
    and ${L.cacheReadTokens} = 0 and ${L.cacheWriteTokens} = 0)::int`,
  costUsd: sql<number>`coalesce(sum(${L.costUsd}), 0)::float8`,
  estimatedUsd: sql<number>`coalesce(sum(${L.costUsd}) filter (where ${L.costIsEstimate}), 0)::float8`,
  reportedUsd: sql<number>`coalesce(sum(${L.costUsd}) filter (where not ${L.costIsEstimate}), 0)::float8`,
  estimatedCalls: sql<number>`count(*) filter (where ${L.costIsEstimate})::int`,
  inputTokens: sql<number>`coalesce(sum(${L.inputTokens}), 0)::float8`,
  outputTokens: sql<number>`coalesce(sum(${L.outputTokens}), 0)::float8`,
  cacheReadTokens: sql<number>`coalesce(sum(${L.cacheReadTokens}), 0)::float8`,
  cacheWriteTokens: sql<number>`coalesce(sum(${L.cacheWriteTokens}), 0)::float8`,
  avgLatencyMs: sql<number>`coalesce(round(avg(${L.latencyMs})), 0)::float8`,
  p50LatencyMs: sql<number>`coalesce(percentile_cont(0.5) within group (order by ${L.latencyMs}), 0)::float8`,
  models: sql<string[]>`coalesce(array_agg(distinct ${L.model} order by ${L.model}), '{}')`,
  purposes: sql<string[]>`coalesce(array_agg(distinct ${L.purpose} order by ${L.purpose}), '{}')`,
  firstAt: sql<Date>`min(${L.createdAt})`,
  lastAt: sql<Date>`max(${L.createdAt})`,
};

type AggRow = { [K in keyof typeof aggregates]: (typeof aggregates)[K]["_"]["type"] };

function finish(r: AggRow) {
  return {
    calls: r.calls,
    failedCalls: r.failedCalls,
    zeroTokenCalls: r.zeroTokenCalls,
    costUsd: usd(r.costUsd),
    estimatedUsd: usd(r.estimatedUsd),
    reportedUsd: usd(r.reportedUsd),
    /** Any part of the cost is an estimate (e.g. codex CLI probes). */
    costIsEstimate: r.estimatedCalls > 0,
    allEstimated: r.calls > 0 && r.estimatedCalls === r.calls,
    estimatedCalls: r.estimatedCalls,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    avgLatencyMs: r.avgLatencyMs,
    p50LatencyMs: r.p50LatencyMs,
    models: r.models,
    purposes: r.purposes,
    firstAt: r.firstAt ? new Date(r.firstAt).toISOString() : null,
    lastAt: r.lastAt ? new Date(r.lastAt).toISOString() : null,
  };
}

export async function getCosts(db: Db, workspaceId: string, opts: { groupBy: CostGroupBy; since?: Date }) {
  const callLimit = await getCallLimit(db, workspaceId);
  const conds: SQL[] = [eq(L.workspaceId, workspaceId)];
  if (opts.since) conds.push(sql`${L.createdAt} >= ${opts.since.toISOString()}`);
  const where = and(...conds);

  const [totalsRow] = await db.select(aggregates).from(L).where(where);

  let groups: ({ key: string | null; label: string; meta: Record<string, unknown> } & ReturnType<typeof finish>)[];
  switch (opts.groupBy) {
    case "purpose": {
      const rows = await db.select({ purpose: L.purpose, ...aggregates }).from(L).where(where).groupBy(L.purpose);
      groups = rows.map(({ purpose, ...a }) => ({ key: purpose, label: purpose, meta: {}, ...finish(a) }));
      break;
    }
    case "page": {
      const rows = await db
        .select({ pageId: pages.id, url: pages.url, path: pages.path, title: pages.title, ...aggregates })
        .from(L)
        .leftJoin(refreshRuns, eq(refreshRuns.id, L.refreshRunId))
        .leftJoin(pages, eq(pages.id, refreshRuns.pageId))
        .where(where)
        .groupBy(pages.id, pages.url, pages.path, pages.title);
      groups = rows.map(({ pageId, url, path, title, ...a }) => ({
        key: pageId,
        label: path ?? "(workspace-level: brand, AEO, other)",
        meta: { url, path, title },
        ...finish(a),
      }));
      break;
    }
    case "prompt": {
      const rows = await db
        .select({ promptId: aeoPrompts.id, text: aeoPrompts.text, intent: aeoPrompts.intent, ...aggregates })
        .from(L)
        .leftJoin(aeoProbeRuns, eq(aeoProbeRuns.id, L.aeoProbeRunId))
        .leftJoin(aeoPrompts, eq(aeoPrompts.id, aeoProbeRuns.promptId))
        .where(where)
        .groupBy(aeoPrompts.id, aeoPrompts.text, aeoPrompts.intent);
      groups = rows.map(({ promptId, text, intent, ...a }) => ({
        key: promptId,
        label: text ?? "(not an AEO probe)",
        meta: { intent },
        ...finish(a),
      }));
      break;
    }
    case "run": {
      const rows = await db
        .select({
          runId: refreshRuns.id,
          state: refreshRuns.state,
          trigger: refreshRuns.trigger,
          runCreatedAt: refreshRuns.createdAt,
          pageId: pages.id,
          path: pages.path,
          url: pages.url,
          ...aggregates,
        })
        .from(L)
        .leftJoin(refreshRuns, eq(refreshRuns.id, L.refreshRunId))
        .leftJoin(pages, eq(pages.id, refreshRuns.pageId))
        .where(where)
        .groupBy(refreshRuns.id, refreshRuns.state, refreshRuns.trigger, refreshRuns.createdAt, pages.id, pages.path, pages.url);
      groups = rows.map(({ runId, state, trigger, runCreatedAt, pageId, path, url, ...a }) => ({
        key: runId,
        label: runId ? `${path ?? "?"} · ${state}` : "(not a refresh run)",
        meta: { state, trigger, runCreatedAt: runCreatedAt ? runCreatedAt.toISOString() : null, pageId, path, url },
        ...finish(a),
      }));
      break;
    }
  }
  // Attributed groups by cost desc; the unattributed (null key) bucket last.
  groups.sort((a, b) => (a.key === null ? 1 : 0) - (b.key === null ? 1 : 0) || b.costUsd - a.costUsd || a.label.localeCompare(b.label));
  return {
    callLimit,
    groupBy: opts.groupBy,
    since: opts.since ? opts.since.toISOString() : null,
    totals: totalsRow ? finish(totalsRow) : null,
    groups,
  };
}
