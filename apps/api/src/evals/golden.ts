/**
 * Golden set builder: a JSON-serializable snapshot of real refresh runs (hunks, diffs, claims, invariant reports
 * first-pass vs final, judge result, models, cost) read back from Postgres. Nothing here calls an LLM.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { asc, desc, eq, inArray } from "drizzle-orm";
import {
  applyHunks,
  InvariantReportSchema,
  renderSectionsMarkdown,
  unifiedDiff,
  type CannibalizationConflict,
  type ClaimVerification,
  type EvalResult,
  type InvariantReport,
  type LocateError,
  type PriorityBreakdown,
  type RefreshHunk,
} from "@maintouch/shared";
import {
  claimVerifications,
  evalRuns,
  llmCostLedger,
  pages,
  refreshHunks,
  refreshRuns,
  runSteps,
} from "../db/schema.js";
import type { RepairRecord } from "../refresh/drafter.js";
import { hunkFromRow } from "../refresh/pipeline.js";
import { PROMPT_VERSION, RUBRIC_VERSION } from "../refresh/prompts.js";
import type { DbExecutor } from "../refresh/state-machine.js";

export interface GoldenHunk extends RefreshHunk {
  id: string;
  ordinal: number;
  invariantsPassed: boolean;
  invariantViolations: string[];
  cannibalization: CannibalizationConflict[];
  reviewStatus: string;
  /** Unified diff originalText → proposedText. */
  diff: string;
}

export interface GoldenClaim extends ClaimVerification {
  hunkId: string;
  verifierModel: string;
}

export interface LedgerRollup {
  calls: number;
  failedCalls: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
  costIsEstimate: boolean;
}

export interface GoldenRun {
  runId: string;
  state: string;
  trigger: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  page: {
    url: string;
    path: string;
    title: string;
    h1: string;
    pageType: string;
    publishedAt: string | null;
    modifiedAt: string | null;
    contentHash: string;
    baseContentHash: string | null;
    /** True when the stored page changed after the run drafted against baseContentHash (diffs may not apply). */
    snapshotChangedSinceRun: boolean;
  };
  priority: { score: number | null; breakdown: PriorityBreakdown | null };
  draft: {
    promptVersion: string | null;
    summary: string | null;
    targetQueries: string[];
    /** Run-level cannibalization: this draft's target queries vs every other crawled page. */
    targetQueryConflicts: CannibalizationConflict[];
    revisionHash: string | null;
    diffStats: unknown;
  };
  hunks: GoldenHunk[];
  /** Whole-page unified diff from applying every locatable hunk (applyHunks → renderSectionsMarkdown). */
  pageDiff: { diff: string; appliedHunks: number[]; applyErrors: LocateError[] };
  claims: GoldenClaim[];
  claimSummary: { verified: number; needs_review: number; ungrounded: number };
  invariants: { initial: InvariantReport | null; final: InvariantReport | null };
  repair: RepairRecord | null;
  eval: (EvalResult & { judgeModel: string; rubricVersion: string; costUsd: number; evalCaseId: string | null }) | null;
  autoApprovable: boolean | null;
  models: {
    llmProvider: string | null;
    draftModel: string | null;
    verifierModels: string[];
    judgeModel: string | null;
    engines: string[];
  };
  cost: { totalUsd: number; byPurpose: Record<string, LedgerRollup> };
  steps: {
    step: string;
    status: string;
    attempt: number;
    durationMs: number | null;
    costUsd: number;
    error: string | null;
    startedAt: string;
  }[];
}

export interface GoldenSet {
  generatedAt: string;
  promptVersion: string;
  rubricVersion: string;
  /** Distinct LLM providers used across runs (e.g. "cli", "anthropic"). */
  provider: string;
  providers: string[];
  engines: string[];
  runCount: number;
  runs: GoldenRun[];
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Narrow a persisted drafting-step output (jsonb, untyped) to the fields the golden set needs. */
function readDraftingOutput(output: unknown) {
  const o = (output && typeof output === "object" ? output : {}) as Record<string, unknown>;
  const report = (x: unknown): InvariantReport | null => {
    const parsed = InvariantReportSchema.safeParse(x);
    return parsed.success ? parsed.data : null;
  };
  return {
    promptVersion: typeof o.promptVersion === "string" ? o.promptVersion : null,
    summary: typeof o.summary === "string" ? o.summary : null,
    targetQueries: Array.isArray(o.targetQueries) ? o.targetQueries.filter((q): q is string => typeof q === "string") : [],
    targetQueryConflicts: (() => {
      const c = o.cannibalization as { targetQueryConflicts?: unknown } | undefined;
      return Array.isArray(c?.targetQueryConflicts) ? (c.targetQueryConflicts as CannibalizationConflict[]) : [];
    })(),
    diffStats: o.diffStats ?? null,
    initial: report(o.initialInvariantReport),
    final: report(o.finalInvariantReport),
    repair: o.repair && typeof o.repair === "object" ? (o.repair as RepairRecord) : null,
  };
}

type LedgerRowLike = Pick<
  typeof llmCostLedger.$inferSelect,
  "purpose" | "costUsd" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "latencyMs" | "success" | "costIsEstimate"
>;

/** Sum ledger rows into per-key buckets (default key: purpose). */
export function rollupLedger<R extends LedgerRowLike>(
  rows: R[],
  key: (r: R) => string = (r) => r.purpose,
): Record<string, LedgerRollup> {
  const out: Record<string, LedgerRollup> = {};
  for (const r of rows) {
    const k = key(r);
    const acc = (out[k] ??= {
      calls: 0,
      failedCalls: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      latencyMs: 0,
      costIsEstimate: false,
    });
    acc.calls += 1;
    if (!r.success) acc.failedCalls += 1;
    acc.costUsd += r.costUsd;
    acc.inputTokens += r.inputTokens;
    acc.outputTokens += r.outputTokens;
    acc.cacheReadTokens += r.cacheReadTokens;
    acc.cacheWriteTokens += r.cacheWriteTokens;
    acc.latencyMs += r.latencyMs;
    acc.costIsEstimate ||= r.costIsEstimate;
  }
  return out;
}

export async function buildGoldenRun(db: DbExecutor, runId: string): Promise<GoldenRun> {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new Error(`refresh run ${runId} not found`);
  const [page] = await db.select().from(pages).where(eq(pages.id, run.pageId));
  if (!page) throw new Error(`page ${run.pageId} not found`);

  const hunkRows = await db
    .select()
    .from(refreshHunks)
    .where(eq(refreshHunks.refreshRunId, runId))
    .orderBy(asc(refreshHunks.ordinal));
  const hunks = hunkRows.map(hunkFromRow);
  const goldenHunks: GoldenHunk[] = hunkRows.map((r, i) => ({
    ...hunks[i]!,
    id: r.id,
    ordinal: r.ordinal,
    invariantsPassed: r.invariantsPassed,
    invariantViolations: r.invariantViolations,
    cannibalization: r.cannibalization,
    reviewStatus: r.reviewStatus,
    diff: unifiedDiff(r.originalText, r.proposedText, `${page.path}#${r.anchor} (hunk ${r.ordinal}, ${r.changeType})`),
  }));

  const applied = applyHunks(page.sections, hunks);
  const before = renderSectionsMarkdown(page.h1, page.sections);
  const after = renderSectionsMarkdown(page.h1, applied.sections);

  const indexByHunkId = new Map(hunkRows.map((h, i) => [h.id, i]));
  const claimRows = await db
    .select()
    .from(claimVerifications)
    .where(eq(claimVerifications.refreshRunId, runId))
    .orderBy(asc(claimVerifications.createdAt));
  const claims: GoldenClaim[] = claimRows.map((c) => ({
    hunkIndex: indexByHunkId.get(c.hunkId) ?? -1,
    hunkId: c.hunkId,
    claim: c.claim,
    claimType: c.claimType,
    status: c.status,
    factId: c.factId,
    sourceUrl: c.sourceUrl,
    evidenceSnippet: c.evidenceSnippet,
    reasoning: c.reasoning,
    evidenceVerbatim: c.evidenceVerbatim,
    downgradedFrom: c.downgradedFrom,
    origin: c.origin,
    verifierModel: c.verifierModel,
  }));
  const claimSummary = { verified: 0, needs_review: 0, ungrounded: 0 };
  for (const c of claims) claimSummary[c.status] += 1;

  const stepRows = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt));
  const drafting = [...stepRows].reverse().find((s) => s.step === "drafting" && s.status === "succeeded");
  const d = readDraftingOutput(drafting?.output);

  const [ev] = await db.select().from(evalRuns).where(eq(evalRuns.refreshRunId, runId)).orderBy(desc(evalRuns.createdAt)).limit(1);
  const ledgerRows = await db.select().from(llmCostLedger).where(eq(llmCostLedger.refreshRunId, runId));
  const byPurpose = rollupLedger(ledgerRows);
  const ledgerTotal = ledgerRows.reduce((s, r) => s + r.costUsd, 0);

  return {
    runId: run.id,
    state: run.state,
    trigger: run.trigger,
    error: run.error,
    createdAt: run.createdAt.toISOString(),
    startedAt: iso(run.startedAt),
    completedAt: iso(run.completedAt),
    page: {
      url: page.url,
      path: page.path,
      title: page.title,
      h1: page.h1,
      pageType: page.pageType,
      publishedAt: iso(page.publishedAt),
      modifiedAt: iso(page.modifiedAt),
      contentHash: page.contentHash,
      baseContentHash: run.baseContentHash,
      snapshotChangedSinceRun: run.baseContentHash !== null && run.baseContentHash !== page.contentHash,
    },
    priority: { score: run.priorityScore, breakdown: run.priorityBreakdown },
    draft: {
      promptVersion: d.promptVersion,
      summary: d.summary,
      targetQueries: d.targetQueries,
      targetQueryConflicts: d.targetQueryConflicts,
      revisionHash: run.revisionHash,
      diffStats: d.diffStats,
    },
    hunks: goldenHunks,
    pageDiff: { diff: unifiedDiff(before, after, page.path), appliedHunks: applied.applied, applyErrors: applied.errors },
    claims,
    claimSummary,
    invariants: { initial: d.initial, final: d.final ?? ev?.invariantReport ?? null },
    repair: d.repair,
    eval: ev
      ? {
          judge: ev.judge,
          overallScore: ev.overallScore,
          deterministicPassed: ev.deterministicPassed,
          ungroundedClaims: ev.claimSummary.ungrounded,
          needsReviewClaims: ev.claimSummary.needs_review,
          passed: ev.passed,
          gateReasons: ev.gateReasons,
          judgeModel: ev.judgeModel,
          rubricVersion: ev.rubricVersion,
          costUsd: ev.costUsd,
          evalCaseId: ev.evalCaseId,
        }
      : null,
    autoApprovable: run.autoApprovable,
    models: {
      llmProvider: run.llmProvider,
      draftModel: run.draftModel,
      verifierModels: [...new Set(claimRows.map((c) => c.verifierModel))],
      judgeModel: ev?.judgeModel ?? null,
      engines: [...new Set(ledgerRows.map((r) => r.engine))].sort(),
    },
    cost: { totalUsd: ledgerTotal > 0 ? ledgerTotal : run.totalCostUsd, byPurpose },
    steps: stepRows.map((s) => ({
      step: s.step,
      status: s.status,
      attempt: s.attempt,
      durationMs: s.durationMs,
      costUsd: s.costUsd,
      error: s.error,
      startedAt: s.startedAt.toISOString(),
    })),
  };
}

export async function buildGoldenSet(db: DbExecutor, runIds: string[]): Promise<GoldenSet> {
  const runs: GoldenRun[] = [];
  for (const id of runIds) runs.push(await buildGoldenRun(db, id));
  const providers = [...new Set(runs.map((r) => r.models.llmProvider).filter((p): p is string => !!p))].sort();
  // Provider recorded on the run is set at drafting; fall back to ledger providers for runs that failed earlier.
  if (providers.length === 0 && runIds.length) {
    const rows = await db
      .selectDistinct({ provider: llmCostLedger.provider })
      .from(llmCostLedger)
      .where(inArray(llmCostLedger.refreshRunId, runIds));
    providers.push(...rows.map((r) => r.provider).sort());
  }
  return {
    generatedAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    rubricVersion: RUBRIC_VERSION,
    provider: providers.join("+") || "unknown",
    providers,
    engines: [...new Set(runs.flatMap((r) => r.models.engines))].sort(),
    runCount: runs.length,
    runs,
  };
}

export async function writeGoldenSet(filePath: string, set: GoldenSet): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(set, null, 2)}\n`, "utf8");
}
