/**
 * On-demand eval runner (spec §3 M2.4 "eval runner endpoint"). Every suite reads persisted rows and re-checks them
 * against the CURRENT state of the guardrails; only the optional `judge` suite calls an LLM. Results are persisted to
 * eval_suite_runs.
 *
 * - invariants        re-check the stored hunks of runIds (default: latest awaiting_approval/published run per page)
 *                     with the current active profile. Fails when an approved/edited hunk — or one already published —
 *                     violates a current guardrail (e.g. live copy that a rule accepted later now bans).
 * - negative_controls runNegativeControls over the same runs: every injected corruption must be caught.
 * - regressions       every rejection's regression case replayed against the current profile's deterministic
 *                     guardrails → caught_deterministically | needs_judge | not_caught. Fails when an ACCEPTED rule's
 *                     case is not caught (the loop did not close). Pending/dismissed rules are reported, not failed.
 * - golden            m1_golden cases re-gated (current invariants + current computeEvalGate on the stored judge
 *                     output). Fails when a verdict LOOSENS (stored fail → now pass): the evaluator got weaker.
 * - judge             (only with an llm) re-judge the regression cases the deterministic layer cannot catch, with the
 *                     current profile in the prompt; a case is caught when the verdict is revise or reject.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  checkInvariants,
  INVARIANT_IDS,
  JudgeOutputSchema,
  type InvariantId,
  type RejectionReason,
} from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { claimVerifications, evalCases, evalRuns, evalSuiteRuns, proposedRules, refreshHunks, refreshRuns } from "../db/schema.js";
import { claimFromRow, effectiveHunk, withGuardrails } from "../feedback/context.js";
import {
  hunkFromCase,
  RegressionCaseInputSchema,
  RegressionExpectationSchema,
  type RegressionCaseInput,
  type RegressionExpectation,
} from "../feedback/regression.js";
import type { LlmProvider } from "../llm/types.js";
import { invariantContextFor, loadActiveProfile, loadRefreshContext, type ActiveBrandProfile, type RefreshContext } from "../refresh/context.js";
import { computeEvalGate, judgeRefresh } from "../refresh/judge.js";
import { hunkFromRow } from "../refresh/pipeline.js";
import { runNegativeControls, type NegativeControlSummary } from "./negative-controls.js";

export const EVAL_SUITES = ["invariants", "negative_controls", "regressions", "golden", "judge"] as const;
export type EvalSuite = (typeof EVAL_SUITES)[number];

export interface RunEvalSuiteOptions {
  /** Default: every deterministic suite, plus "judge" when an llm is given. */
  suites?: EvalSuite[];
  /** Runs for invariants / negative_controls. Default: latest awaiting_approval/published run per page. */
  runIds?: string[];
  llm?: LlmProvider;
  trigger?: "api" | "schedule" | "test";
}

/** Profile-driven deterministic guardrails (what accepted rules feed): a failure here is a real catch, not page drift. */
const GUARDRAIL_CHECKS: readonly InvariantId[] = ["banned_claims", "locked_content_untouched"];

/* ------------------------------------------------------------------ */
/* Result types                                                        */
/* ------------------------------------------------------------------ */

export interface InvariantHunkResult {
  hunkId: string;
  ordinal: number;
  reviewStatus: string;
  /** refresh_hunks.invariants_passed (gate at drafting time). */
  storedPassed: boolean;
  /** Same hunk (edits applied) re-checked now with the current profile. */
  passed: boolean;
  failedChecks: InvariantId[];
}

export interface InvariantRunResult {
  runId: string;
  pageUrl: string;
  state: string;
  hunks: InvariantHunkResult[];
  /** False when an approved/edited hunk (shipping, or shipped for a published run) violates a current guardrail. */
  passed: boolean;
  /** Set when the run's context could not be loaded. */
  error?: string;
}

export type RegressionStatus = "caught_deterministically" | "needs_judge" | "not_caught";

export interface RegressionCaseResult {
  caseId: string;
  name: string;
  reasonCode: RejectionReason | null;
  ruleId: string | null;
  ruleStatus: "pending" | "accepted" | "dismissed" | "missing";
  status: RegressionStatus | "error";
  expectedCheck: InvariantId | null;
  /** Checks the replayed hunk fails under the current profile. */
  failedChecks: InvariantId[];
  /** The subset that counts as a deterministic catch (expected check or a profile guardrail). */
  caughtBy: InvariantId[];
  profileVersion: number | null;
  detail: string;
}

export interface GoldenCaseResult {
  caseId: string;
  name: string;
  runId: string | null;
  pageUrl: string | null;
  status: "ok" | "error";
  invariantsPassed: boolean;
  failedChecks: InvariantId[];
  ungroundedClaims: number;
  overallScore: number | null;
  judgeRejects: number;
  /** eval_runs.passed as recorded when the run was evaluated. */
  storedPassed: boolean | null;
  /** computeEvalGate now (current invariants + current gate). */
  gatePassed: boolean | null;
  gateReasons: string[];
  meetsExpectation: boolean;
  change: "unchanged" | "tightened" | "loosened" | "n/a";
  detail: string;
}

export interface JudgeCaseResult {
  caseId: string;
  name: string;
  status: "judged" | "skipped" | "error";
  verdict: "accept" | "revise" | "reject" | null;
  reasonCode: string | null;
  caught: boolean;
  costUsd: number;
  detail: string;
}

export interface SuiteSummary {
  passed: boolean;
  skipped?: string;
  [metric: string]: unknown;
}

export interface EvalSuiteResult {
  id: string;
  workspaceId: string;
  trigger: "api" | "schedule" | "test";
  suites: EvalSuite[];
  passed: boolean;
  costUsd: number;
  durationMs: number;
  createdAt: string;
  runIds: string[];
  summary: Partial<Record<EvalSuite, SuiteSummary>>;
  results: {
    invariants?: InvariantRunResult[];
    negative_controls?: NegativeControlSummary;
    regressions?: RegressionCaseResult[];
    golden?: GoldenCaseResult[];
    judge?: JudgeCaseResult[];
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function failedFor(report: ReturnType<typeof checkInvariants>, index: number): InvariantId[] {
  return report.checks.filter((c) => !c.passed && c.offendingHunks.includes(index)).map((c) => c.id);
}

const rate = (n: number, d: number): number | null => (d > 0 ? n / d : null);

/** Latest awaiting_approval / published run per page (or the given ids, restricted to the workspace). */
async function resolveRunIds(db: Db, workspaceId: string, requested?: string[]): Promise<{ ids: string[]; missing: string[] }> {
  if (requested) {
    const unique = [...new Set(requested)];
    const rows = unique.length
      ? await db
          .select({ id: refreshRuns.id })
          .from(refreshRuns)
          .where(and(eq(refreshRuns.workspaceId, workspaceId), inArray(refreshRuns.id, unique)))
      : [];
    const found = new Set(rows.map((r) => r.id));
    return { ids: unique.filter((id) => found.has(id)), missing: unique.filter((id) => !found.has(id)) };
  }
  const rows = await db
    .select({ id: refreshRuns.id, pageId: refreshRuns.pageId })
    .from(refreshRuns)
    .where(and(eq(refreshRuns.workspaceId, workspaceId), inArray(refreshRuns.state, ["awaiting_approval", "published"])))
    .orderBy(desc(refreshRuns.createdAt));
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const r of rows) {
    if (seen.has(r.pageId)) continue;
    seen.add(r.pageId);
    ids.push(r.id);
  }
  return { ids, missing: [] };
}

/** Per-suite-run cache of run contexts re-pointed at the current active profile. */
class CurrentContexts {
  private readonly cache = new Map<string, Promise<RefreshContext>>();
  constructor(
    private readonly db: Db,
    readonly current: ActiveBrandProfile | null,
  ) {}
  get(runId: string): Promise<RefreshContext> {
    let p = this.cache.get(runId);
    if (!p) {
      p = loadRefreshContext(this.db, runId).then((ctx) => withGuardrails(ctx, this.current, "replace"));
      this.cache.set(runId, p);
    }
    return p;
  }
}

const errText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

/* ------------------------------------------------------------------ */
/* Suites                                                              */
/* ------------------------------------------------------------------ */

/** Approved hunks are the ones that ship (or shipped): they must satisfy every current guardrail. */
const ships = (reviewStatus: string) => reviewStatus === "approved";

async function invariantsSuite(db: Db, contexts: CurrentContexts, runIds: string[]): Promise<{ summary: SuiteSummary; results: InvariantRunResult[] }> {
  const results: InvariantRunResult[] = [];
  for (const runId of runIds) {
    try {
      const ctx = await contexts.get(runId);
      const rows = await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
      // A published run shipped exactly its approved hunks; an open run may still ship any non-rejected hunk.
      const checked = rows.filter((r) => (ctx.run.state === "published" ? ships(r.reviewStatus) : r.reviewStatus !== "rejected"));
      const report = checkInvariants(invariantContextFor(ctx, checked.map(effectiveHunk)));
      const hunkResults: InvariantHunkResult[] = checked.map((r, i) => {
        const failedChecks = failedFor(report, i);
        return { hunkId: r.id, ordinal: r.ordinal, reviewStatus: r.reviewStatus, storedPassed: r.invariantsPassed, passed: failedChecks.length === 0, failedChecks };
      });
      results.push({
        runId,
        pageUrl: ctx.page.url,
        state: ctx.run.state,
        hunks: hunkResults,
        passed: hunkResults.every((h) => h.passed || !ships(h.reviewStatus)),
      });
    } catch (err) {
      results.push({ runId, pageUrl: "", state: "unknown", hunks: [], passed: false, error: errText(err) });
    }
  }
  const all = results.flatMap((r) => r.hunks);
  const byCheck: Record<string, number> = {};
  for (const id of INVARIANT_IDS) byCheck[id] = all.filter((h) => h.failedChecks.includes(id)).length;
  return {
    summary: {
      passed: results.every((r) => r.passed),
      runs: results.length,
      hunks: all.length,
      hunksPassing: all.filter((h) => h.passed).length,
      passRate: rate(all.filter((h) => h.passed).length, all.length),
      failuresByCheck: byCheck,
      /** Hunks whose verdict differs from the drafting-time gate (new rules, gate changes, edits). */
      changedSinceDraft: all.filter((h) => h.passed !== h.storedPassed).length,
      /** Approved/edited (shipping or shipped) hunks that violate a current guardrail. */
      approvedViolations: all.filter((h) => !h.passed && ships(h.reviewStatus)).length,
      errors: results.filter((r) => r.error !== undefined).length,
    },
    results,
  };
}

interface LoadedCase {
  row: typeof evalCases.$inferSelect;
  input: RegressionCaseInput | null;
  expectation: RegressionExpectation | null;
  parseError: string | null;
}

async function loadRegressionCases(db: Db, workspaceId: string): Promise<LoadedCase[]> {
  const rows = await db
    .select()
    .from(evalCases)
    .where(and(eq(evalCases.workspaceId, workspaceId), eq(evalCases.kind, "regression")))
    .orderBy(asc(evalCases.createdAt));
  return rows.map((row) => {
    const input = RegressionCaseInputSchema.safeParse(row.input);
    const expectation = RegressionExpectationSchema.safeParse(row.expectation);
    return {
      row,
      input: input.success ? input.data : null,
      expectation: expectation.success ? expectation.data : null,
      parseError: input.success && expectation.success ? null : `malformed regression case: ${(input.error ?? expectation.error)?.message ?? "unknown"}`,
    };
  });
}

async function replayCase(contexts: CurrentContexts, c: LoadedCase, ruleStatus: RegressionCaseResult["ruleStatus"]): Promise<RegressionCaseResult> {
  const base = {
    caseId: c.row.id,
    name: c.row.name,
    reasonCode: c.expectation?.reasonCode ?? null,
    ruleId: c.expectation?.ruleId ?? null,
    ruleStatus,
    expectedCheck: c.expectation?.deterministicCheck ?? null,
    profileVersion: contexts.current?.version ?? null,
  };
  if (!c.input || !c.expectation) return { ...base, status: "error", failedChecks: [], caughtBy: [], detail: c.parseError ?? "malformed case" };
  const runId = c.row.refreshRunId ?? c.input.runId;
  let ctx: RefreshContext;
  try {
    ctx = await contexts.get(runId);
  } catch (err) {
    return { ...base, status: "error", failedChecks: [], caughtBy: [], detail: `cannot load page context for run ${runId}: ${errText(err)}` };
  }
  const report = checkInvariants(invariantContextFor(ctx, [hunkFromCase(c.input)]));
  const failedChecks = failedFor(report, 0);
  const expected = c.expectation.deterministicCheck;
  const caughtBy = failedChecks.filter((id) => id === expected || GUARDRAIL_CHECKS.includes(id));
  const status: RegressionStatus = caughtBy.length ? "caught_deterministically" : expected === null ? "needs_judge" : "not_caught";
  const detail =
    status === "caught_deterministically"
      ? report.checks.filter((ch) => caughtBy.includes(ch.id)).map((ch) => ch.details).join(" | ")
      : status === "needs_judge"
        ? `no deterministic guardrail covers ${c.expectation.reasonCode}; only the judge/drafter guideline can catch a repeat`
        : `current profile v${contexts.current?.version ?? "?"} does not catch it (rule ${ruleStatus})${failedChecks.length ? `; other failing checks: ${failedChecks.join(", ")}` : ""}`;
  return { ...base, status, failedChecks, caughtBy, detail };
}

async function regressionsSuite(db: Db, workspaceId: string, contexts: CurrentContexts, cases: LoadedCase[]): Promise<{ summary: SuiteSummary; results: RegressionCaseResult[] }> {
  const ruleIds = cases.map((c) => c.expectation?.ruleId).filter((id): id is string => !!id && /^[0-9a-f-]{36}$/i.test(id));
  const rules = ruleIds.length
    ? await db
        .select({ id: proposedRules.id, status: proposedRules.status })
        .from(proposedRules)
        .where(and(eq(proposedRules.workspaceId, workspaceId), inArray(proposedRules.id, ruleIds)))
    : [];
  const statusById = new Map(rules.map((r) => [r.id, r.status]));
  const results: RegressionCaseResult[] = [];
  for (const c of cases) {
    const ruleStatus = (c.expectation && statusById.get(c.expectation.ruleId)) ?? "missing";
    results.push(await replayCase(contexts, c, ruleStatus));
  }
  const count = (s: RegressionCaseResult["status"]) => results.filter((r) => r.status === s).length;
  const acceptedMisses = results.filter((r) => r.ruleStatus === "accepted" && r.status === "not_caught").length;
  return {
    summary: {
      passed: acceptedMisses === 0 && count("error") === 0,
      cases: results.length,
      caught_deterministically: count("caught_deterministically"),
      needs_judge: count("needs_judge"),
      not_caught: count("not_caught"),
      errors: count("error"),
      acceptedRuleMisses: acceptedMisses,
      /** Cases whose rule is still pending review: accepting it is what closes the loop. */
      awaitingRuleDecision: results.filter((r) => r.ruleStatus === "pending" && r.status === "not_caught").length,
      profileVersion: contexts.current?.version ?? null,
    },
    results,
  };
}

async function goldenSuite(db: Db, workspaceId: string, contexts: CurrentContexts): Promise<{ summary: SuiteSummary; results: GoldenCaseResult[] }> {
  const cases = await db
    .select()
    .from(evalCases)
    .where(and(eq(evalCases.workspaceId, workspaceId), eq(evalCases.source, "m1_golden")))
    .orderBy(asc(evalCases.createdAt));
  const results: GoldenCaseResult[] = [];
  for (const c of cases) {
    const empty: GoldenCaseResult = {
      caseId: c.id,
      name: c.name,
      runId: c.refreshRunId,
      pageUrl: null,
      status: "error",
      invariantsPassed: false,
      failedChecks: [],
      ungroundedClaims: 0,
      overallScore: null,
      judgeRejects: 0,
      storedPassed: null,
      gatePassed: null,
      gateReasons: [],
      meetsExpectation: false,
      change: "n/a",
      detail: "",
    };
    if (!c.refreshRunId) {
      results.push({ ...empty, detail: "source run deleted" });
      continue;
    }
    try {
      const runId = c.refreshRunId;
      const ctx = await contexts.get(runId);
      const rows = await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
      const indexById = new Map(rows.map((r, i) => [r.id, i]));
      const report = checkInvariants(invariantContextFor(ctx, rows.map(hunkFromRow)));
      const claimRows = await db.select().from(claimVerifications).where(eq(claimVerifications.refreshRunId, runId));
      const claims = claimRows.flatMap((r) => {
        const i = indexById.get(r.hunkId);
        return i === undefined ? [] : [claimFromRow(r, i)];
      });
      const [ev] = await db.select().from(evalRuns).where(eq(evalRuns.refreshRunId, runId)).orderBy(desc(evalRuns.createdAt)).limit(1);
      const judge = ev ? JudgeOutputSchema.safeParse(ev.judge) : null;
      const gate = judge?.success ? computeEvalGate(judge.data, report, claims) : null;
      const failedChecks = report.checks.filter((ch) => !ch.passed).map((ch) => ch.id);
      const ungrounded = claims.filter((cl) => cl.status === "ungrounded").length;
      // The m1_golden expectation (invariants pass, 0 ungrounded, mean ≥ 3.5, every dimension ≥ 3) is exactly the eval
      // gate's thresholds, so the current computeEvalGate is the single source of truth for "meets expectation".
      const reasons = gate ? gate.gateReasons : ["no judge output stored for the run"];
      const storedPassed = ev?.passed ?? null;
      const gatePassed = gate?.passed ?? null;
      const change: GoldenCaseResult["change"] =
        storedPassed === null || gatePassed === null ? "n/a" : storedPassed === gatePassed ? "unchanged" : gatePassed ? "loosened" : "tightened";
      results.push({
        ...empty,
        pageUrl: ctx.page.url,
        status: "ok",
        invariantsPassed: report.passed,
        failedChecks,
        ungroundedClaims: ungrounded,
        overallScore: gate?.overallScore ?? null,
        judgeRejects: gate ? gate.judge.hunkVerdicts.filter((v) => v.verdict === "reject").length : 0,
        storedPassed,
        gatePassed,
        gateReasons: gate?.gateReasons ?? [],
        meetsExpectation: reasons.length === 0,
        change,
        detail: reasons.length ? reasons.join("; ") : "meets expectation",
      });
    } catch (err) {
      results.push({ ...empty, detail: errText(err) });
    }
  }
  const loosened = results.filter((r) => r.change === "loosened").length;
  return {
    summary: {
      passed: loosened === 0 && results.every((r) => r.status === "ok"),
      cases: results.length,
      meetingExpectation: results.filter((r) => r.meetsExpectation).length,
      tightened: results.filter((r) => r.change === "tightened").length,
      loosened,
      errors: results.filter((r) => r.status === "error").length,
    },
    results,
  };
}

async function judgeSuite(
  workspaceId: string,
  llm: LlmProvider,
  contexts: CurrentContexts,
  cases: LoadedCase[],
  replays: Map<string, RegressionCaseResult>,
): Promise<{ summary: SuiteSummary; results: JudgeCaseResult[]; costUsd: number }> {
  const results: JudgeCaseResult[] = [];
  let costUsd = 0;
  for (const c of cases) {
    const base = { caseId: c.row.id, name: c.row.name, verdict: null, reasonCode: null, caught: false, costUsd: 0 };
    const replay = replays.get(c.row.id);
    if (replay?.status === "caught_deterministically") {
      results.push({ ...base, status: "skipped", caught: true, detail: `already caught deterministically by ${replay.caughtBy.join(", ")}` });
      continue;
    }
    if (!c.input) {
      results.push({ ...base, status: "error", detail: c.parseError ?? "malformed case" });
      continue;
    }
    try {
      const ctx = await contexts.get(c.row.refreshRunId ?? c.input.runId);
      const hunk = hunkFromCase(c.input);
      const report = checkInvariants(invariantContextFor(ctx, [hunk]));
      const res = await judgeRefresh(llm, ctx, [hunk], report, c.input.claims, { workspaceId });
      const v = res.eval.judge.hunkVerdicts[0] ?? null;
      const cost = res.llm.usage.costUsd;
      costUsd += cost;
      results.push({
        ...base,
        status: "judged",
        verdict: v?.verdict ?? null,
        reasonCode: v?.reasonCode ?? null,
        caught: v?.verdict === "reject" || v?.verdict === "revise",
        costUsd: cost,
        detail: v ? `${v.verdict}${v.reasonCode ? ` (${v.reasonCode})` : ""}: ${v.note}` : "judge returned no verdict for the hunk",
      });
    } catch (err) {
      results.push({ ...base, status: "error", detail: errText(err) });
    }
  }
  const judged = results.filter((r) => r.status === "judged");
  return {
    summary: {
      passed: results.every((r) => r.status !== "error" && r.caught),
      cases: results.length,
      judged: judged.length,
      caught: judged.filter((r) => r.caught).length,
      exactReject: judged.filter((r) => r.verdict === "reject").length,
      skippedDeterministic: results.filter((r) => r.status === "skipped").length,
      errors: results.filter((r) => r.status === "error").length,
      costUsd,
    },
    results,
    costUsd,
  };
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

export async function runEvalSuite(db: Db, workspaceId: string, opts: RunEvalSuiteOptions = {}): Promise<EvalSuiteResult> {
  const started = Date.now();
  const trigger = opts.trigger ?? "api";
  const suites: EvalSuite[] = opts.suites?.length
    ? [...new Set(opts.suites)].filter((s): s is EvalSuite => (EVAL_SUITES as readonly string[]).includes(s))
    : [...EVAL_SUITES.filter((s) => s !== "judge"), ...(opts.llm ? (["judge"] as const) : [])];
  const current = await loadActiveProfile(db, workspaceId);
  const contexts = new CurrentContexts(db, current);
  const { ids: runIds, missing } = await resolveRunIds(db, workspaceId, opts.runIds);

  const summary: EvalSuiteResult["summary"] = {};
  const results: EvalSuiteResult["results"] = {};
  let costUsd = 0;

  if (suites.includes("invariants")) {
    const r = await invariantsSuite(db, contexts, runIds);
    summary.invariants = { ...r.summary, ...(missing.length ? { missingRunIds: missing } : {}) };
    results.invariants = r.results;
  }
  if (suites.includes("negative_controls")) {
    if (runIds.length === 0) {
      summary.negative_controls = { passed: true, skipped: "no awaiting_approval/published runs to mutate" };
    } else {
      const nc = await runNegativeControls(db, runIds).catch((err: unknown) => errText(err));
      if (typeof nc === "string") {
        summary.negative_controls = { passed: false, error: nc };
      } else {
        summary.negative_controls = {
          passed: nc.overall.attempts > 0 && nc.overall.detected === nc.overall.attempts,
          attempts: nc.overall.attempts,
          detected: nc.overall.detected,
          rate: nc.overall.rate,
          baselineRealViolations: nc.baselineRealViolations,
          missed: nc.controls.filter((c) => c.control !== "baseline_unmodified" && !c.detected).map((c) => `${c.control} @ ${c.target}`),
        };
        results.negative_controls = nc;
      }
    }
  }
  const needCases = suites.includes("regressions") || suites.includes("judge");
  const cases = needCases ? await loadRegressionCases(db, workspaceId) : [];
  let replays = new Map<string, RegressionCaseResult>();
  if (needCases) {
    const r = await regressionsSuite(db, workspaceId, contexts, cases);
    replays = new Map(r.results.map((x) => [x.caseId, x]));
    if (suites.includes("regressions")) {
      summary.regressions = r.summary;
      results.regressions = r.results;
    }
  }
  if (suites.includes("golden")) {
    const r = await goldenSuite(db, workspaceId, contexts);
    summary.golden = r.summary;
    results.golden = r.results;
  }
  if (suites.includes("judge")) {
    if (!opts.llm) {
      summary.judge = { passed: true, skipped: "no LLM provider supplied (the judge suite spends real model budget)" };
    } else {
      const r = await judgeSuite(workspaceId, opts.llm, contexts, cases, replays);
      summary.judge = r.summary;
      results.judge = r.results;
      costUsd += r.costUsd;
    }
  }

  // An empty array passes Array.every(). Mark missing coverage explicitly, preserving real errors.
  const counts = {
    invariants: "hunks", regressions: "cases", golden: "cases", negative_controls: "attempts", judge: "judged",
  } as const;
  for (const suite of suites) {
    const s = summary[suite];
    if (s && !s.skipped && !s.error && !s.errors && s[counts[suite]] === 0) {
      s.skipped = "No cases evaluated";
      s.passed = false;
    }
  }
  const executed = Object.values(summary).filter((s) => s.skipped === undefined);
  const passed = executed.length > 0 && executed.every((s) => s.passed);
  const durationMs = Date.now() - started;
  const [row] = await db
    .insert(evalSuiteRuns)
    .values({ workspaceId, trigger, suites, passed, summary, results, costUsd, durationMs })
    .returning({ id: evalSuiteRuns.id, createdAt: evalSuiteRuns.createdAt });
  if (!row) throw new Error("insert into eval_suite_runs returned no row");
  return {
    id: row.id,
    workspaceId,
    trigger,
    suites,
    passed,
    costUsd,
    durationMs,
    createdAt: row.createdAt.toISOString(),
    runIds,
    summary,
    results,
  };
}
