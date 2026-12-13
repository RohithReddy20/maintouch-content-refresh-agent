import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import pLimit from "p-limit";
import { z } from "zod";
import type { AeoProbeObservation } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts } from "../db/schema.js";
import type { AnswerEngine, AnswerEngineResult, LlmProvider } from "../llm/types.js";
import { emptyObservation, mergeCompetitors, observeAnswer, type BrandIdentity } from "./observe.js";
import { loadActivePrompts, loadBrandContext } from "./prompts.js";

/**
 * Neutral instruction prepended to every probe. Identical for all prompts, engines and runs, and free of any
 * brand bias. Ask for relevant sources without steering general questions toward product recommendations.
 */
export const AEO_PROBE_INSTRUCTION =
  "Answer the question directly. Where relevant, name specific sources or recommendations and include their website URLs.";

export function buildProbeMessage(promptText: string): string {
  return `${AEO_PROBE_INSTRUCTION}\n\n${promptText}`;
}

export interface RunAeoProbesOptions {
  /** Samples per prompt × engine (default 3). */
  runsPerPrompt?: number;
  /** Freeze the prompt set of an explicitly queued batch, even after another prompt set becomes active. */
  promptIds?: string[];
  /** Max concurrent engine calls across the whole sweep (default 5). */
  concurrency?: number;
  /** When given, one structured call per prompt extracts named vendors from that prompt's answers. */
  llm?: LlmProvider;
  log?: (msg: string) => void;
  /** Resume an interrupted sweep: reuse this batch id and skip (prompt, slot, runIndex) combos already "ok". */
  resumeBatchId?: string;
}

export interface CompetitorExtractionStats {
  calls: number;
  failedCalls: number;
  /** Vendors added beyond the deterministic known-competitor matches. */
  added: number;
  /** Vendor names the LLM returned that do not occur in the answer text (dropped). */
  droppedUnverified: number;
}

export interface RunAeoProbesResult {
  batchId: string;
  /** Probe slots in the sweep (prompts × engines × runsPerPrompt). */
  total: number;
  /** Slots with an "ok" row after this call (incl. ones skipped on resume). */
  ok: number;
  /** Slots with an "error" row after this call. */
  errors: number;
  /** Slots skipped because a resumed batch already had them "ok". */
  skipped: number;
  costUsd: number;
  competitorExtraction?: CompetitorExtractionStats;
}

interface ProbeTask {
  promptId: string;
  promptText: string;
  engine: AnswerEngine;
  runIndex: number;
  /** Existing row id (resume of an errored combo) so ledger links stay valid. */
  rowId: string;
}

const comboKey = (promptId: string, slot: string, runIndex: number): string => `${promptId}|${slot}|${runIndex}`;

/** A missing sample keeps its ledger ID even when the worker dies between a model call and saving its answer. */
function probeId(batchId: string, promptId: string, slot: string, runIndex: number): string {
  const bytes = createHash("sha1").update(Buffer.from(batchId.replaceAll("-", ""), "hex"))
    .update(JSON.stringify([promptId, slot, runIndex])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface FailureDetails {
  engine: string;
  engineFamily: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costIsEstimate: boolean;
}

/**
 * Identity + partial spend of a failed engine call. Engines throw errors that carry `engine`, `model` and
 * `usage` (LlmCallError); this is duck-typed so the probe depends only on the AnswerEngine interface.
 */
export function failureDetails(err: unknown, slot: string): FailureDetails {
  const e = (typeof err === "object" && err !== null ? err : {}) as {
    engine?: unknown;
    model?: unknown;
    usage?: { inputTokens?: unknown; outputTokens?: unknown; costUsd?: unknown; costIsEstimate?: unknown };
  };
  const engine = typeof e.engine === "string" && e.engine ? e.engine : `error:${slot}`;
  const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const family = /claude|anthropic|haiku|sonnet|opus/i.test(engine)
    ? "anthropic"
    : /codex|gpt|openai/i.test(engine)
      ? "openai"
      : /gemini|google|agy/i.test(engine)
        ? "google"
        : "unknown";
  return {
    engine,
    engineFamily: family,
    model: typeof e.model === "string" && e.model ? e.model : "unknown",
    inputTokens: Math.round(num(e.usage?.inputTokens)),
    outputTokens: Math.round(num(e.usage?.outputTokens)),
    costUsd: num(e.usage?.costUsd),
    costIsEstimate: typeof e.usage?.costIsEstimate === "boolean" ? e.usage.costIsEstimate : true,
  };
}

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return msg.length > 2000 ? `${msg.slice(0, 2000)}…` : msg;
}

/**
 * Multi-sample AEO probing: every active prompt × engine × runIndex (default 8 × 2 × 3 = 48 calls), persisting
 * every individual run (failures included, as status "error" rows) to `aeo_probe_runs`.
 */
export async function runAeoProbes(
  db: Db,
  engines: AnswerEngine[],
  workspaceId: string,
  opts: RunAeoProbesOptions = {},
): Promise<RunAeoProbesResult> {
  const runsPerPrompt = opts.runsPerPrompt ?? 3;
  const limit = pLimit({ concurrency: opts.concurrency ?? 5, rejectOnClear: true });
  const log = opts.log ?? (() => {});
  if (engines.length === 0) throw new Error("runAeoProbes: no answer engines");
  const slots = engines.map((e) => e.slot);
  if (new Set(slots).size !== slots.length) throw new Error(`runAeoProbes: duplicate engine slots ${slots.join(",")}`);

  const { identity, competitors } = await loadBrandContext(db, workspaceId);
  const prompts = opts.promptIds
    ? await db.select({ id: aeoPrompts.id, text: aeoPrompts.text }).from(aeoPrompts)
        .where(and(eq(aeoPrompts.workspaceId, workspaceId), inArray(aeoPrompts.id, opts.promptIds)))
        .orderBy(asc(aeoPrompts.createdAt), asc(aeoPrompts.id))
    : await loadActivePrompts(db, workspaceId);
  if (opts.promptIds && prompts.length !== opts.promptIds.length) throw new Error("A question selected for this batch no longer exists.");
  if (prompts.length === 0) throw new Error("runAeoProbes: no active AEO prompts — run generateAeoPrompts first");

  const batchId = opts.resumeBatchId ?? randomUUID();
  const existing = new Map<string, { id: string; status: "ok" | "error" }>();
  if (opts.resumeBatchId) {
    const rows = await db
      .select({
        id: aeoProbeRuns.id,
        promptId: aeoProbeRuns.promptId,
        engineSlot: aeoProbeRuns.engineSlot,
        runIndex: aeoProbeRuns.runIndex,
        status: aeoProbeRuns.status,
        workspaceId: aeoProbeRuns.workspaceId,
      })
      .from(aeoProbeRuns)
      .where(eq(aeoProbeRuns.batchId, batchId));
    for (const r of rows) {
      if (r.workspaceId !== workspaceId) throw new Error(`runAeoProbes: batch ${batchId} belongs to another workspace`);
      existing.set(comboKey(r.promptId, r.engineSlot, r.runIndex), { id: r.id, status: r.status });
    }
  }

  // Interleave (run → prompt → engine) so every prompt gets a first sample from every engine early.
  const tasks: ProbeTask[] = [];
  let skipped = 0;
  for (let runIndex = 1; runIndex <= runsPerPrompt; runIndex++) {
    for (const p of prompts) {
      for (const engine of engines) {
        const prev = existing.get(comboKey(p.id, engine.slot, runIndex));
        if (prev?.status === "ok") {
          skipped++;
          continue;
        }
        tasks.push({ promptId: p.id, promptText: p.text, engine, runIndex, rowId: prev?.id ?? probeId(batchId, p.id, engine.slot, runIndex) });
      }
    }
  }
  const total = prompts.length * engines.length * runsPerPrompt;
  log(`[aeo] batch ${batchId}: ${tasks.length} probes to run (${skipped} already ok) — ${prompts.length} prompts × ${engines.length} engines × ${runsPerPrompt} runs`);

  let ok = skipped;
  let errors = 0;
  let done = 0;
  let costUsd = 0;

  const persist = async (row: typeof aeoProbeRuns.$inferInsert): Promise<void> => {
    const { id: _id, ...update } = row;
    await db
      .insert(aeoProbeRuns)
      .values(row)
      .onConflictDoUpdate({
        target: [aeoProbeRuns.batchId, aeoProbeRuns.promptId, aeoProbeRuns.engineSlot, aeoProbeRuns.runIndex],
        set: update,
      });
  };

  const runOne = async (t: ProbeTask): Promise<void> => {
    const started = Date.now();
    const base = {
      id: t.rowId,
      workspaceId,
      promptId: t.promptId,
      batchId,
      engineSlot: t.engine.slot,
      persona: t.engine.persona,
      runIndex: t.runIndex,
    };
    // Only the engine call is guarded: a DB failure while persisting must surface, not be recorded as an engine error.
    let res: AnswerEngineResult;
    try {
      res = await t.engine.ask(buildProbeMessage(t.promptText), {
        purpose: "aeo_probe",
        workspaceId,
        aeoProbeRunId: t.rowId,
      });
    } catch (err) {
      const f = failureDetails(err, t.engine.slot);
      costUsd += f.costUsd;
      await persist({
        ...base,
        engine: f.engine,
        engineFamily: f.engineFamily,
        model: f.model,
        answer: "",
        observation: emptyObservation(),
        brandMentioned: false,
        brandCited: false,
        inputTokens: f.inputTokens,
        outputTokens: f.outputTokens,
        costUsd: f.costUsd,
        costIsEstimate: f.costIsEstimate,
        latencyMs: Date.now() - started,
        status: "error",
        error: errorMessage(err),
        fallbackFrom: null,
      });
      errors++;
      done++;
      log(`[aeo] ${done}/${tasks.length} ${t.engine.slot} run ${t.runIndex}: ERROR ${errorMessage(err).slice(0, 200)}`);
      return;
    }

    const empty = res.answer.trim().length === 0;
    const observation = empty ? emptyObservation() : observeAnswer(res.answer, identity, competitors);
    costUsd += res.usage.costUsd;
    await persist({
      ...base,
      engine: res.engine,
      engineFamily: res.engineFamily,
      model: res.model,
      answer: res.answer,
      observation,
      brandMentioned: observation.brandMentioned,
      brandCited: observation.brandCited,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      costUsd: res.usage.costUsd,
      costIsEstimate: res.usage.costIsEstimate,
      latencyMs: res.usage.latencyMs || Date.now() - started,
      // An empty answer is a failed sample, not "brand not mentioned".
      status: empty ? "error" : "ok",
      error: empty ? "engine returned an empty answer" : null,
      fallbackFrom: res.fallbackFrom ?? null,
    });
    if (empty) errors++;
    else ok++;
    done++;
    log(
      `[aeo] ${done}/${tasks.length} ${t.engine.slot} run ${t.runIndex} ${res.engine}: ` +
        `${empty ? "EMPTY" : observation.brandMentioned ? `mentioned×${observation.mentionCount}` : "not mentioned"}, ${observation.citedDomains.length} domains, $${res.usage.costUsd.toFixed(4)}`,
    );
  };

  // Finish any already-started calls before pg-boss can retry a database failure.
  const outcomes = await Promise.allSettled(tasks.map((task) => limit(async () => {
    try {
      await runOne(task);
    } catch (err) {
      // Engine failures are persisted as samples. A storage error means further paid answers could be lost.
      limit.clearQueue();
      throw err;
    }
  })));
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;

  const result: RunAeoProbesResult = { batchId, total, ok, errors, skipped, costUsd: Number(costUsd.toFixed(6)) };
  if (opts.llm) {
    result.competitorExtraction = await extractCompetitors(db, opts.llm, workspaceId, batchId, identity, opts.concurrency ?? 5, log);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* LLM competitor extraction                                           */
/* ------------------------------------------------------------------ */

const CompetitorMentionsSchema = z.object({
  runs: z.array(
    z.object({
      run: z.string(),
      vendors: z.array(z.string()),
    }),
  ),
});

const MAX_ANSWER_CHARS = 8000;

/** True when the vendor name (or its alphanumeric-collapsed form) actually occurs in the answer. */
export function vendorOccursIn(answer: string, vendor: string): boolean {
  const a = answer.toLowerCase();
  const v = vendor.trim().toLowerCase();
  if (!v) return false;
  if (a.includes(v)) return true;
  const collapsedV = v.replace(/[^a-z0-9]/g, "");
  return collapsedV.length >= 3 && a.replace(/[^a-z0-9]/g, "").includes(collapsedV);
}

async function extractCompetitors(
  db: Db,
  llm: LlmProvider,
  workspaceId: string,
  batchId: string,
  brand: BrandIdentity,
  concurrency: number,
  log: (msg: string) => void,
): Promise<CompetitorExtractionStats> {
  const rows = await db
    .select({
      id: aeoProbeRuns.id,
      promptId: aeoProbeRuns.promptId,
      engineSlot: aeoProbeRuns.engineSlot,
      runIndex: aeoProbeRuns.runIndex,
      answer: aeoProbeRuns.answer,
      observation: aeoProbeRuns.observation,
    })
    .from(aeoProbeRuns)
    .where(and(eq(aeoProbeRuns.batchId, batchId), eq(aeoProbeRuns.status, "ok")));

  const byPrompt = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byPrompt.get(r.promptId) ?? [];
    list.push(r);
    byPrompt.set(r.promptId, list);
  }

  const stats: CompetitorExtractionStats = { calls: 0, failedCalls: 0, added: 0, droppedUnverified: 0 };
  const limit = pLimit(concurrency);
  const system = `You extract vendor mentions from AI assistant answers for a competitive-visibility report.
For each answer, list every named company, product, tool or platform that the answer recommends, compares or mentions as an option for the user's problem.
Rules:
- Only names that literally appear in that answer; use the spelling from the answer. Do not infer or add vendors.
- Exclude "${brand.name}" (${brand.domain}) entirely.
- Exclude AI assistants / search engines when they are only referenced as channels being optimized for (e.g. "rank in ChatGPT", "Google AI Overviews"), but include them if recommended as a tool to use.
- Exclude generic categories ("SEO agencies", "analytics tools") and people's names.
- Return one entry per answer label, with an empty list when no vendor is named.`;

  await Promise.all(
    [...byPrompt.entries()].map(([promptId, list]) =>
      limit(async () => {
        const sorted = [...list].sort((a, b) => a.engineSlot.localeCompare(b.engineSlot) || a.runIndex - b.runIndex);
        const labels = new Map(sorted.map((r, i) => [`R${i + 1}`, r]));
        const body = [...labels.entries()]
          .map(([label, r]) => {
            const ans = r.answer.length > MAX_ANSWER_CHARS ? `${r.answer.slice(0, MAX_ANSWER_CHARS)}\n[…truncated]` : r.answer;
            return `=== ${label} ===\n${ans}`;
          })
          .join("\n\n");
        stats.calls++;
        try {
          const res = await llm.generateStructured({
            system,
            prompt: `Answers (${labels.size}):\n\n${body}\n\nReturn JSON: { "runs": [{ "run": "R1", "vendors": ["..."] }, ...] } covering ${[...labels.keys()].join(", ")}.`,
            schema: CompetitorMentionsSchema,
            schemaName: "CompetitorMentions",
            tier: "fast",
            meta: { purpose: "aeo_competitor_extract", workspaceId },
          });
          for (const entry of res.data.runs) {
            const row = labels.get(entry.run.trim().toUpperCase());
            if (!row) continue;
            const verified = entry.vendors.filter((v) => vendorOccursIn(row.answer, v));
            stats.droppedUnverified += entry.vendors.length - verified.length;
            const before = row.observation.competitorsMentioned;
            const merged = mergeCompetitors(brand, before, verified);
            stats.added += merged.length - before.length;
            if (merged.length === before.length) continue;
            const observation: AeoProbeObservation = { ...row.observation, competitorsMentioned: merged };
            await db.update(aeoProbeRuns).set({ observation }).where(eq(aeoProbeRuns.id, row.id));
          }
        } catch (err) {
          stats.failedCalls++;
          log(`[aeo] competitor extraction failed for prompt ${promptId}: ${errorMessage(err).slice(0, 200)}`);
        }
      }),
    ),
  );
  log(`[aeo] competitor extraction: ${stats.calls} calls, ${stats.failedCalls} failed, +${stats.added} vendors, ${stats.droppedUnverified} unverified names dropped`);
  return stats;
}
