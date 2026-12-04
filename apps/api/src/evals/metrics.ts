/**
 * M1 report metrics, computed only from persisted rows (refresh_runs, run_steps, refresh_hunks,
 * claim_verifications, eval_runs, llm_cost_ledger, aeo_probe_runs). Pure aggregation — no LLM calls.
 */
import { eq, inArray } from "drizzle-orm";
import {
  CHANGE_TYPES,
  INVARIANT_IDS,
  InvariantReportSchema,
  RUBRIC_DIMENSIONS,
  type ClaimStatus,
  type InvariantId,
  type InvariantReport,
  type RubricDimension,
} from "@maintouch/shared";
import {
  aeoProbeRuns,
  claimVerifications,
  evalRuns,
  llmCostLedger,
  pages,
  refreshHunks,
  refreshRuns,
  runSteps,
} from "../db/schema.js";
import { PROMPT_VERSION, RUBRIC_VERSION } from "../refresh/prompts.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { rollupLedger, type LedgerRollup } from "./golden.js";

export interface M1MetricsInput {
  workspaceId: string;
  runIds: string[];
  aeoBatchId?: string | null;
}

export interface Rate {
  passed: number;
  total: number;
  /** passed / total, or null when total = 0. */
  rate: number | null;
}

export interface Stats {
  n: number;
  mean: number | null;
  min: number | null;
  max: number | null;
  p50: number | null;
  p95: number | null;
}

type StatusCounts = Record<ClaimStatus, number>;
type InvariantRates = Record<InvariantId, Rate>;

export interface M1Metrics {
  generatedAt: string;
  promptVersion: string;
  rubricVersion: string;
  runs: {
    total: number;
    byState: Record<string, number>;
    withDraft: number;
    withEval: number;
    evalPassed: number;
    autoApprovable: number;
    failed: { runId: string; url: string; error: string | null }[];
  };
  hunks: {
    total: number;
    /** Hunk count of the first-pass drafts (before repair). */
    initialTotal: number;
    byChangeType: Record<string, number>;
    byRiskLevel: Record<string, number>;
    withCannibalizationConflicts: number;
    cannibalizationBySeverity: Record<string, number>;
    perRunCount: Stats;
  };
  invariants: {
    /** Fraction of hunks NOT offending each check; `all` = hunks passing every check. */
    hunkLevel: { initial: InvariantRates & { all: Rate }; final: InvariantRates & { all: Rate } };
    /** Fraction of runs whose report passed each check; `all` = report.passed. */
    runLevel: { initial: InvariantRates & { all: Rate }; final: InvariantRates & { all: Rate } };
    diffRatio: { initial: Stats; final: Stats };
    repair: {
      runsAttempted: number;
      hunksSent: number;
      hunksReplaced: number;
      /** Hunks sent for repair that pass every invariant afterwards. */
      hunksFixed: number;
      repairCallErrors: number;
    };
  };
  claims: {
    total: number;
    byStatus: StatusCounts;
    byChangeType: Record<string, StatusCounts>;
    byClaimType: Record<string, StatusCounts>;
    deterministicOrigin: number;
    deterministicByStatus: StatusCounts;
    /** Claims whose status the deterministic gate changed (e.g. LLM said verified, evidence didn't check out). */
    downgrades: number;
    downgradesByFrom: Record<string, number>;
    evidenceVerbatim: number;
    withFactId: number;
    perRun: ({ runId: string; url: string } & StatusCounts)[];
  };
  rubric: {
    perDimension: Record<RubricDimension, Stats>;
    overall: Stats;
    perPage: {
      runId: string;
      url: string;
      overallScore: number;
      passed: boolean;
      deterministicPassed: boolean;
      gateReasons: string[];
      scores: Partial<Record<RubricDimension, number>>;
      judgeModel: string;
    }[];
    gateReasonCounts: Record<string, number>;
  };
  judge: {
    verdicts: Record<"accept" | "revise" | "reject", number>;
    reasonCodes: Record<string, number>;
    verdictsByChangeType: Record<string, Record<string, number>>;
    failureModes: { tag: string; count: number }[];
    models: string[];
  };
  cost: {
    refreshRuns: {
      totalUsd: number;
      byPurpose: Record<string, LedgerRollup>;
      byRun: { runId: string; url: string; costUsd: number; calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }[];
      byModel: Record<string, LedgerRollup>;
    };
    /** Every ledger row of the workspace (includes brand extraction, AEO prompt generation, reruns). */
    workspace: { totalUsd: number; byPurpose: Record<string, LedgerRollup> };
    aeoBatch: {
      batchId: string;
      probes: number;
      okProbes: number;
      costUsd: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostShare: number | null;
      byEngine: Record<string, { probes: number; costUsd: number; inputTokens: number; outputTokens: number; latencyMs: Stats }>;
    } | null;
  };
  latency: {
    stepDurationMs: Record<string, Stats & { failedAttempts: number }>;
    llmLatencyMsByPurpose: Record<string, Stats>;
    /** First step start → last step finish, per run. */
    runWallClockMs: Stats;
    aeoProbeLatencyMs: Stats | null;
  };
}

/* ------------------------------------------------------------------ */
/* Small pure helpers (exported for tests)                             */
/* ------------------------------------------------------------------ */

export function stats(values: number[]): Stats {
  const xs = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (xs.length === 0) return { n: 0, mean: null, min: null, max: null, p50: null, p95: null };
  const q = (p: number) => xs[Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1))]!;
  return {
    n: xs.length,
    mean: xs.reduce((a, b) => a + b, 0) / xs.length,
    min: xs[0]!,
    max: xs[xs.length - 1]!,
    p50: q(0.5),
    p95: q(0.95),
  };
}

export function rate(passed: number, total: number): Rate {
  return { passed, total, rate: total > 0 ? passed / total : null };
}

const emptyStatus = (): StatusCounts => ({ verified: 0, needs_review: 0, ungrounded: 0 });

function inc(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

/** Hunk-level and run-level invariant pass rates over a list of reports. */
export function invariantRates(reports: InvariantReport[]): {
  hunk: InvariantRates & { all: Rate };
  run: InvariantRates & { all: Rate };
} {
  const hunkTotal = reports.reduce((s, r) => s + r.hunkPassed.length, 0);
  const hunk = {} as InvariantRates & { all: Rate };
  const run = {} as InvariantRates & { all: Rate };
  for (const id of INVARIANT_IDS) {
    let offending = 0;
    let runsPassed = 0;
    for (const r of reports) {
      const check = r.checks.find((c) => c.id === id);
      const n = r.hunkPassed.length;
      offending += check ? new Set(check.offendingHunks.filter((i) => i >= 0 && i < n)).size : 0;
      if (!check || check.passed) runsPassed += 1;
    }
    hunk[id] = rate(hunkTotal - offending, hunkTotal);
    run[id] = rate(runsPassed, reports.length);
  }
  hunk.all = rate(reports.reduce((s, r) => s + r.hunkPassed.filter(Boolean).length, 0), hunkTotal);
  run.all = rate(reports.filter((r) => r.passed).length, reports.length);
  return { hunk, run };
}

function parseReport(x: unknown): InvariantReport | null {
  const parsed = InvariantReportSchema.safeParse(x);
  return parsed.success ? parsed.data : null;
}

interface RepairLike {
  attempted?: boolean;
  items?: { hunkIndex: number }[];
  replaced?: number[];
  error?: string | null;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

export async function computeM1Metrics(db: DbExecutor, input: M1MetricsInput): Promise<M1Metrics> {
  const runIds = [...new Set(input.runIds)];
  const has = runIds.length > 0;

  const runs = has ? await db.select().from(refreshRuns).where(inArray(refreshRuns.id, runIds)) : [];
  const pageIds = [...new Set(runs.map((r) => r.pageId))];
  const pageRows = pageIds.length
    ? await db.select({ id: pages.id, url: pages.url }).from(pages).where(inArray(pages.id, pageIds))
    : [];
  const urlByPage = new Map(pageRows.map((p) => [p.id, p.url]));
  const urlByRun = new Map(runs.map((r) => [r.id, urlByPage.get(r.pageId) ?? "(unknown page)"]));

  const hunkRows = has ? await db.select().from(refreshHunks).where(inArray(refreshHunks.refreshRunId, runIds)) : [];
  const claimRows = has ? await db.select().from(claimVerifications).where(inArray(claimVerifications.refreshRunId, runIds)) : [];
  const evalRows = has ? await db.select().from(evalRuns).where(inArray(evalRuns.refreshRunId, runIds)) : [];
  const stepRows = has ? await db.select().from(runSteps).where(inArray(runSteps.refreshRunId, runIds)) : [];
  const runLedger = has ? await db.select().from(llmCostLedger).where(inArray(llmCostLedger.refreshRunId, runIds)) : [];
  const wsLedger = await db.select().from(llmCostLedger).where(eq(llmCostLedger.workspaceId, input.workspaceId));

  // Latest eval per run.
  const evalByRun = new Map<string, (typeof evalRows)[number]>();
  for (const e of evalRows) {
    if (!e.refreshRunId) continue;
    const prev = evalByRun.get(e.refreshRunId);
    if (!prev || e.createdAt > prev.createdAt) evalByRun.set(e.refreshRunId, e);
  }

  /* ---------------- runs ---------------- */
  const byState: Record<string, number> = {};
  for (const r of runs) inc(byState, r.state);

  /* ---------------- drafting outputs (initial vs final invariants, repair) ---------------- */
  const draftingByRun = new Map<string, (typeof stepRows)[number]>();
  for (const s of stepRows) {
    if (s.step !== "drafting" || s.status !== "succeeded") continue;
    const prev = draftingByRun.get(s.refreshRunId);
    if (!prev || s.startedAt > prev.startedAt) draftingByRun.set(s.refreshRunId, s);
  }
  const initialReports: InvariantReport[] = [];
  const finalReports: InvariantReport[] = [];
  const repairAgg = { runsAttempted: 0, hunksSent: 0, hunksReplaced: 0, hunksFixed: 0, repairCallErrors: 0 };
  for (const s of draftingByRun.values()) {
    const o = (s.output ?? {}) as Record<string, unknown>;
    const initial = parseReport(o.initialInvariantReport);
    const final = parseReport(o.finalInvariantReport);
    if (initial) initialReports.push(initial);
    if (final) finalReports.push(final);
    const repair = (o.repair ?? null) as RepairLike | null;
    if (repair?.attempted) {
      repairAgg.runsAttempted += 1;
      const sent = (repair.items ?? []).map((i) => i.hunkIndex);
      repairAgg.hunksSent += sent.length;
      repairAgg.hunksReplaced += repair.replaced?.length ?? 0;
      if (repair.error) repairAgg.repairCallErrors += 1;
      if (final) repairAgg.hunksFixed += sent.filter((i) => final.hunkPassed[i] === true).length;
    }
  }
  const initialRates = invariantRates(initialReports);
  const finalRates = invariantRates(finalReports);

  /* ---------------- hunks ---------------- */
  const hunkById = new Map(hunkRows.map((h) => [h.id, h]));
  const byChangeType: Record<string, number> = Object.fromEntries(CHANGE_TYPES.map((c) => [c, 0]));
  const byRiskLevel: Record<string, number> = {};
  const cannibalizationBySeverity: Record<string, number> = {};
  for (const h of hunkRows) {
    inc(byChangeType, h.changeType);
    inc(byRiskLevel, h.riskLevel);
    for (const c of h.cannibalization) inc(cannibalizationBySeverity, c.severity);
  }
  const hunksPerRun = new Map<string, number>();
  for (const h of hunkRows) hunksPerRun.set(h.refreshRunId, (hunksPerRun.get(h.refreshRunId) ?? 0) + 1);

  /* ---------------- claims ---------------- */
  const claimsByStatus = emptyStatus();
  const claimsByChangeType: Record<string, StatusCounts> = {};
  const claimsByClaimType: Record<string, StatusCounts> = {};
  const deterministicByStatus = emptyStatus();
  const downgradesByFrom: Record<string, number> = {};
  const perRunClaims = new Map<string, StatusCounts>();
  let deterministicOrigin = 0;
  let downgrades = 0;
  let evidenceVerbatim = 0;
  let withFactId = 0;
  for (const c of claimRows) {
    claimsByStatus[c.status] += 1;
    const ct = hunkById.get(c.hunkId)?.changeType ?? "unknown";
    (claimsByChangeType[ct] ??= emptyStatus())[c.status] += 1;
    (claimsByClaimType[c.claimType] ??= emptyStatus())[c.status] += 1;
    const pr = perRunClaims.get(c.refreshRunId) ?? emptyStatus();
    pr[c.status] += 1;
    perRunClaims.set(c.refreshRunId, pr);
    if (c.origin === "deterministic") {
      deterministicOrigin += 1;
      deterministicByStatus[c.status] += 1;
    }
    if (c.downgradedFrom) {
      downgrades += 1;
      inc(downgradesByFrom, `${c.downgradedFrom}→${c.status}`);
    }
    if (c.evidenceVerbatim) evidenceVerbatim += 1;
    if (c.factId) withFactId += 1;
  }

  /* ---------------- rubric + judge ---------------- */
  const dimValues = Object.fromEntries(RUBRIC_DIMENSIONS.map((d) => [d, [] as number[]])) as Record<RubricDimension, number[]>;
  const gateReasonCounts: Record<string, number> = {};
  const verdicts = { accept: 0, revise: 0, reject: 0 };
  const reasonCodes: Record<string, number> = {};
  const verdictsByChangeType: Record<string, Record<string, number>> = {};
  const failureModes: Record<string, number> = {};
  const perPage: M1Metrics["rubric"]["perPage"] = [];
  for (const [runId, e] of evalByRun) {
    const scores: Partial<Record<RubricDimension, number>> = {};
    for (const s of e.judge.scores) {
      dimValues[s.dimension].push(s.score);
      scores[s.dimension] = s.score;
    }
    for (const g of e.gateReasons) inc(gateReasonCounts, g.replace(/[\d.]+/g, "N"));
    const runHunks = hunkRows.filter((h) => h.refreshRunId === runId).sort((a, b) => a.ordinal - b.ordinal);
    for (const v of e.judge.hunkVerdicts) {
      verdicts[v.verdict] += 1;
      if (v.reasonCode) inc(reasonCodes, v.reasonCode);
      const ct = runHunks[v.hunkIndex]?.changeType ?? "unknown";
      inc((verdictsByChangeType[ct] ??= {}), v.verdict);
    }
    for (const tag of e.judge.failureModes) inc(failureModes, tag.trim().toLowerCase());
    perPage.push({
      runId,
      url: urlByRun.get(runId) ?? "",
      overallScore: e.overallScore,
      passed: e.passed,
      deterministicPassed: e.deterministicPassed,
      gateReasons: e.gateReasons,
      scores,
      judgeModel: e.judgeModel,
    });
  }
  perPage.sort((a, b) => b.overallScore - a.overallScore);

  /* ---------------- cost ---------------- */
  const byRunLedger = rollupLedger(runLedger, (r) => r.refreshRunId ?? "");
  const aeo = input.aeoBatchId ? await aeoBatchMetrics(db, input.aeoBatchId) : null;

  /* ---------------- latency ---------------- */
  const stepDurationMs: M1Metrics["latency"]["stepDurationMs"] = {};
  const stepsByName = new Map<string, typeof stepRows>();
  for (const s of stepRows) stepsByName.set(s.step, [...(stepsByName.get(s.step) ?? []), s]);
  for (const [step, rows] of stepsByName) {
    stepDurationMs[step] = {
      ...stats(rows.filter((r) => r.status === "succeeded" && r.durationMs !== null).map((r) => r.durationMs!)),
      failedAttempts: rows.filter((r) => r.status === "failed").length,
    };
  }
  const llmLatencyMsByPurpose: Record<string, Stats> = {};
  const latByPurpose = new Map<string, number[]>();
  for (const r of runLedger) latByPurpose.set(r.purpose, [...(latByPurpose.get(r.purpose) ?? []), r.latencyMs]);
  for (const [p, xs] of latByPurpose) llmLatencyMsByPurpose[p] = stats(xs);
  const wallClock: number[] = [];
  for (const id of runIds) {
    const rows = stepRows.filter((s) => s.refreshRunId === id);
    if (!rows.length) continue;
    const start = Math.min(...rows.map((r) => r.startedAt.getTime()));
    const end = Math.max(...rows.map((r) => (r.finishedAt ?? r.startedAt).getTime()));
    wallClock.push(end - start);
  }

  return {
    generatedAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    rubricVersion: RUBRIC_VERSION,
    runs: {
      total: runs.length,
      byState,
      withDraft: draftingByRun.size,
      withEval: evalByRun.size,
      evalPassed: [...evalByRun.values()].filter((e) => e.passed).length,
      autoApprovable: runs.filter((r) => r.autoApprovable === true).length,
      failed: runs.filter((r) => r.state === "failed").map((r) => ({ runId: r.id, url: urlByRun.get(r.id) ?? "", error: r.error })),
    },
    hunks: {
      total: hunkRows.length,
      initialTotal: initialReports.reduce((s, r) => s + r.hunkPassed.length, 0),
      byChangeType,
      byRiskLevel,
      withCannibalizationConflicts: hunkRows.filter((h) => h.cannibalization.length > 0).length,
      cannibalizationBySeverity,
      perRunCount: stats([...hunksPerRun.values()]),
    },
    invariants: {
      hunkLevel: { initial: initialRates.hunk, final: finalRates.hunk },
      runLevel: { initial: initialRates.run, final: finalRates.run },
      diffRatio: { initial: stats(initialReports.map((r) => r.diffRatio)), final: stats(finalReports.map((r) => r.diffRatio)) },
      repair: repairAgg,
    },
    claims: {
      total: claimRows.length,
      byStatus: claimsByStatus,
      byChangeType: claimsByChangeType,
      byClaimType: claimsByClaimType,
      deterministicOrigin,
      deterministicByStatus,
      downgrades,
      downgradesByFrom,
      evidenceVerbatim,
      withFactId,
      perRun: runIds.map((id) => ({ runId: id, url: urlByRun.get(id) ?? "", ...(perRunClaims.get(id) ?? emptyStatus()) })),
    },
    rubric: {
      perDimension: Object.fromEntries(RUBRIC_DIMENSIONS.map((d) => [d, stats(dimValues[d])])) as Record<RubricDimension, Stats>,
      overall: stats([...evalByRun.values()].map((e) => e.overallScore)),
      perPage,
      gateReasonCounts,
    },
    judge: {
      verdicts,
      reasonCodes,
      verdictsByChangeType,
      failureModes: Object.entries(failureModes)
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
      models: [...new Set([...evalByRun.values()].map((e) => e.judgeModel))].sort(),
    },
    cost: {
      refreshRuns: {
        totalUsd: runLedger.reduce((s, r) => s + r.costUsd, 0),
        byPurpose: rollupLedger(runLedger),
        byRun: runIds.map((id) => {
          const r = byRunLedger[id];
          return {
            runId: id,
            url: urlByRun.get(id) ?? "",
            costUsd: r?.costUsd ?? 0,
            calls: r?.calls ?? 0,
            inputTokens: r?.inputTokens ?? 0,
            outputTokens: r?.outputTokens ?? 0,
            cacheReadTokens: r?.cacheReadTokens ?? 0,
            cacheWriteTokens: r?.cacheWriteTokens ?? 0,
          };
        }),
        byModel: rollupLedger(runLedger, (r) => r.model),
      },
      workspace: { totalUsd: wsLedger.reduce((s, r) => s + r.costUsd, 0), byPurpose: rollupLedger(wsLedger) },
      aeoBatch: aeo?.cost ?? null,
    },
    latency: {
      stepDurationMs,
      llmLatencyMsByPurpose,
      runWallClockMs: stats(wallClock),
      aeoProbeLatencyMs: aeo?.latency ?? null,
    },
  };
}

async function aeoBatchMetrics(
  db: DbExecutor,
  batchId: string,
): Promise<{ cost: NonNullable<M1Metrics["cost"]["aeoBatch"]>; latency: Stats }> {
  const rows = await db.select().from(aeoProbeRuns).where(eq(aeoProbeRuns.batchId, batchId));
  const byEngine: NonNullable<M1Metrics["cost"]["aeoBatch"]>["byEngine"] = {};
  const latByEngine = new Map<string, number[]>();
  for (const r of rows) {
    const e = (byEngine[r.engine] ??= { probes: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, latencyMs: stats([]) });
    e.probes += 1;
    e.costUsd += r.costUsd;
    e.inputTokens += r.inputTokens;
    e.outputTokens += r.outputTokens;
    latByEngine.set(r.engine, [...(latByEngine.get(r.engine) ?? []), r.latencyMs]);
  }
  for (const [engine, xs] of latByEngine) byEngine[engine]!.latencyMs = stats(xs);
  const costUsd = rows.reduce((s, r) => s + r.costUsd, 0);
  const estimated = rows.filter((r) => r.costIsEstimate).reduce((s, r) => s + r.costUsd, 0);
  return {
    cost: {
      batchId,
      probes: rows.length,
      okProbes: rows.filter((r) => r.status === "ok").length,
      costUsd,
      inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
      outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
      estimatedCostShare: costUsd > 0 ? estimated / costUsd : null,
      byEngine,
    },
    latency: stats(rows.map((r) => r.latencyMs)),
  };
}
