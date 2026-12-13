/**
 * AEO visibility matrix, dry-run prioritization and page cooldowns (AEO Visibility & Prioritization view,
 * Runs & Reliability console). All read-only.
 */
import { and, asc, desc, eq, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { aeoProbeRuns, pages, refreshRuns } from "../../db/schema.js";
import { domainOf, normalizeDomain } from "../../aeo/observe.js";
import { aeoSummary } from "../../aeo/stability.js";
import { lastNoChangeAt } from "../../refresh/cooldown.js";
import { prioritizeCandidates } from "../../prioritize/prioritize.js";
import { notFound } from "../errors.js";
import { cooldownStatus, gscModeLabel, iso } from "../serialize.js";
import { latestAeoBatchId } from "../../worker/priority.js";
import { requireWorkspace } from "./workspaces.js";

const ANSWER_EXCERPT_CHARS = 360;

/* ------------------------------------------------------------------ */
/* AEO                                                                 */
/* ------------------------------------------------------------------ */

export async function listAeoBatches(db: Db, workspaceId: string) {
  return db
    .select({
      batchId: aeoProbeRuns.batchId,
      probes: sql<number>`count(*)::int`,
      ok: sql<number>`count(*) filter (where ${aeoProbeRuns.status} = 'ok')::int`,
      startedAt: sql<Date>`min(${aeoProbeRuns.createdAt})`,
      finishedAt: sql<Date>`max(${aeoProbeRuns.createdAt})`,
    })
    .from(aeoProbeRuns)
    .where(eq(aeoProbeRuns.workspaceId, workspaceId))
    .groupBy(aeoProbeRuns.batchId)
    .orderBy(desc(sql`max(${aeoProbeRuns.createdAt})`));
}

export async function getAeo(db: Db, workspaceId: string, opts: { batchId?: string } = {}) {
  const site = await requireWorkspace(db, workspaceId);
  const domain = normalizeDomain(site.siteUrl);
  const batches = (await listAeoBatches(db, workspaceId)).map((b) => ({
    ...b,
    startedAt: new Date(b.startedAt).toISOString(),
    finishedAt: new Date(b.finishedAt).toISOString(),
  }));
  const batchId = opts.batchId ?? batches[0]?.batchId ?? null;
  if (opts.batchId && !batches.some((b) => b.batchId === opts.batchId)) throw notFound("AEO probe batch", opts.batchId);
  if (!batchId) {
    return { batchId: null, batches, dimensions: { prompts: 0, engineSlots: 0, samplesPerSlot: 0 }, summary: null, matrix: [] };
  }

  const [summary, probes] = await Promise.all([
    aeoSummary(db, batchId, workspaceId),
    db
      .select({
        id: aeoProbeRuns.id,
        promptId: aeoProbeRuns.promptId,
        engineSlot: aeoProbeRuns.engineSlot,
        engine: aeoProbeRuns.engine,
        engineFamily: aeoProbeRuns.engineFamily,
        model: aeoProbeRuns.model,
        persona: aeoProbeRuns.persona,
        runIndex: aeoProbeRuns.runIndex,
        status: aeoProbeRuns.status,
        error: aeoProbeRuns.error,
        fallbackFrom: aeoProbeRuns.fallbackFrom,
        brandMentioned: aeoProbeRuns.brandMentioned,
        brandCited: aeoProbeRuns.brandCited,
        observation: aeoProbeRuns.observation,
        costUsd: aeoProbeRuns.costUsd,
        costIsEstimate: aeoProbeRuns.costIsEstimate,
        inputTokens: aeoProbeRuns.inputTokens,
        outputTokens: aeoProbeRuns.outputTokens,
        latencyMs: aeoProbeRuns.latencyMs,
        answerChars: sql<number>`char_length(${aeoProbeRuns.answer})::int`,
        answerExcerpt: sql<string>`left(${aeoProbeRuns.answer}, ${ANSWER_EXCERPT_CHARS})`,
        createdAt: aeoProbeRuns.createdAt,
      })
      .from(aeoProbeRuns)
      .where(and(eq(aeoProbeRuns.workspaceId, workspaceId), eq(aeoProbeRuns.batchId, batchId)))
      .orderBy(asc(aeoProbeRuns.promptId), asc(aeoProbeRuns.engineSlot), asc(aeoProbeRuns.runIndex)),
  ]);

  const slots = [...new Set(probes.map((p) => p.engineSlot))].sort();
  const matrix = summary.prompts.map((p) => ({
    promptId: p.promptId,
    text: p.text,
    intent: p.intent,
    topic: p.topic,
    label: p.label,
    mentionRate: p.mentionRate,
    citationRate: p.citationRate,
    costUsd: p.costUsd,
    costIsEstimate: p.costIsEstimate,
    slots: slots.map((slot) => {
      const runs = probes.filter((r) => r.promptId === p.promptId && r.engineSlot === slot);
      const ok = runs.filter((r) => r.status === "ok");
      const mentions = ok.filter((r) => r.brandMentioned).length;
      return {
        slot,
        label: `${mentions}/${ok.length}`,
        runs: runs.length,
        okRuns: ok.length,
        mentions,
        cited: ok.filter((r) => r.brandCited).length,
        enginesUsed: [...new Set(runs.map((r) => r.engine))],
        fallbackRuns: runs.filter((r) => r.fallbackFrom).length,
        samples: runs.map(({ promptId: _p, engineSlot: _s, observation, createdAt, ...r }) => ({
          ...r,
          domainUrl: observation.citedUrls.some(url => {
            const host = domainOf(url);
            return host === domain || !!host?.endsWith("." + domain);
          }),
          competitorsMentioned: observation.competitorsMentioned,
          citedDomains: observation.citedDomains,
          citedUrls: observation.citedUrls,
          mentionCount: observation.mentionCount,
          createdAt: iso(createdAt),
        })),
      };
    }),
  }));
  const maxSamples = Math.max(0, ...matrix.flatMap((m) => m.slots.map((s) => s.runs)));
  return {
    batchId,
    batches,
    dimensions: { prompts: matrix.length, engineSlots: slots.length, samplesPerSlot: maxSamples },
    // Pass-through: every field aeoSummary returns (incl. competitor filtering added by the lead) reaches the UI.
    summary,
    matrix,
  };
}

/* ------------------------------------------------------------------ */
/* Priorities (dry run)                                                */
/* ------------------------------------------------------------------ */

/**
 * Every input prioritizeCandidates reads, reduced to one string. Any crawl, run transition, publish (lastPublishedAt),
 * GSC sync, profile change or settings change produces a new fingerprint.
 */
async function priorityFingerprint(db: Db, workspaceId: string, batchId: string | null): Promise<string> {
  const res = await db.execute<{ fp: string }>(sql`
    select concat_ws('|',
      (select count(*) || ':' || coalesce(max(updated_at)::text, '') from pages where workspace_id = ${workspaceId}),
      (select count(*) || ':' || coalesce(max(updated_at)::text, '') from refresh_runs where workspace_id = ${workspaceId}),
      (select count(*) || ':' || coalesce(max(created_at)::text, '') from gsc_metrics where workspace_id = ${workspaceId}),
      (select count(*) || ':' || count(*) filter (where status = 'ok') || ':' || count(*) filter (where brand_mentioned)
       from aeo_probe_runs where workspace_id = ${workspaceId} and batch_id = ${batchId}),
      (select coalesce(string_agg(id::text || ':' || version, ','), '') from brand_profiles where workspace_id = ${workspaceId} and active),
      (select concat_ws(':', updated_at, gsc_mode, cooldown_days, gsc_last_sync_at, gsc_batch_id) from workspaces where id = ${workspaceId})
    ) as fp`);
  return res.rows[0]?.fp ?? "";
}

/**
 * `findPageClusters` inside prioritizeCandidates is O(pages²) (~1.4 s of ~1.8 s on the 207-page seeded site), so the
 * dry-run ranking is memoized per (workspace, batch, limit) and reused only while the input fingerprint is unchanged.
 * The TTL bounds staleness of time-based inputs (a cooldown expiring with no data change).
 */
const PRIORITY_CACHE_TTL_MS = 5 * 60_000;
const PRIORITY_CACHE_MAX = 32;
const priorityCache = new Map<string, { fingerprint: string; at: number; value: Awaited<ReturnType<typeof prioritizeCandidates>> }>();

/**
 * Ranked refresh candidates WITHOUT creating runs. `prioritizeCandidates` only SELECTs (workspace, profile, pages,
 * active runs, GSC rows, AEO batch) and computes in memory, so calling it here has no side effects.
 */
export async function getPriorities(db: Db, workspaceId: string, opts: { limit: number; batchId?: string; fresh?: boolean }) {
  const ws = await requireWorkspace(db, workspaceId);
  const batchId = opts.batchId ?? await latestAeoBatchId(db, workspaceId);
  if (opts.batchId) {
    const [hit] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(aeoProbeRuns)
      .where(and(eq(aeoProbeRuns.workspaceId, workspaceId), eq(aeoProbeRuns.batchId, opts.batchId)));
    if (!hit?.n) throw notFound("AEO probe batch", opts.batchId);
  }
  const key = `${workspaceId}:${batchId}:${opts.limit}:${ws.gscConnectionVersion}:${ws.gscBatchId}`;
  const fingerprint = await priorityFingerprint(db, workspaceId, batchId);
  const hit = priorityCache.get(key);
  const cached = !opts.fresh && hit !== undefined && hit.fingerprint === fingerprint && Date.now() - hit.at < PRIORITY_CACHE_TTL_MS;
  let result: Awaited<ReturnType<typeof prioritizeCandidates>>;
  let computedAt: number;
  if (cached) {
    result = hit.value;
    computedAt = hit.at;
  } else {
    result = await prioritizeCandidates(db, workspaceId, { batchId, limit: opts.limit });
    computedAt = Date.now();
    priorityCache.delete(key);
    priorityCache.set(key, { fingerprint, at: computedAt, value: result });
    while (priorityCache.size > PRIORITY_CACHE_MAX) priorityCache.delete(priorityCache.keys().next().value!);
  }
  return {
    dryRun: true,
    generatedAt: new Date(computedAt).toISOString(),
    cached,
    gscMode: result.gscSource,
    gscModeLabel: gscModeLabel(result.gscSource),
    workspaceGscMode: ws.gscMode,
    aeoBatchId: batchId,
    limit: opts.limit,
    cooldownDays: ws.cooldownDays,
    selected: result.selected,
    ranked: result.ranked,
    clusters: result.clusters,
    aeoPromptsUsed: result.aeoPromptsUsed,
    warnings: result.warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Cooldowns                                                           */
/* ------------------------------------------------------------------ */

export async function getCooldowns(db: Db, workspaceId: string, now = new Date()) {
  const ws = await requireWorkspace(db, workspaceId);
  const [published, overrides] = await Promise.all([
    db
      .select({ id: pages.id, url: pages.url, path: pages.path, title: pages.title, lastPublishedAt: pages.lastPublishedAt, lastNoChangeAt })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), or(isNotNull(pages.lastPublishedAt), isNotNull(lastNoChangeAt))))
      .orderBy(desc(sql`greatest(${pages.lastPublishedAt}, ${lastNoChangeAt})`)),
    db
      .select({
        runId: refreshRuns.id,
        pageId: refreshRuns.pageId,
        state: refreshRuns.state,
        trigger: refreshRuns.trigger,
        createdAt: refreshRuns.createdAt,
        path: pages.path,
      })
      .from(refreshRuns)
      .innerJoin(pages, eq(pages.id, refreshRuns.pageId))
      .where(and(eq(refreshRuns.workspaceId, workspaceId), eq(refreshRuns.cooldownOverride, true)))
      .orderBy(desc(refreshRuns.createdAt)),
  ]);
  const items = published.map((p) => ({
    pageId: p.id,
    url: p.url,
    path: p.path,
    title: p.title,
    ...cooldownStatus(p.lastPublishedAt, ws.cooldownDays, now, p.lastNoChangeAt),
  }));
  return {
    cooldownDays: ws.cooldownDays,
    now: now.toISOString(),
    active: items.filter((i) => i.inCooldown).length,
    items,
    overrides: overrides.map((o) => ({ ...o, createdAt: iso(o.createdAt) })),
  };
}
