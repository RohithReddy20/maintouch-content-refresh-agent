/**
 * Eval runner against the real local Postgres on throwaway workspaces (never the seeded maintouch.com one). Runs are
 * driven through the real pipeline with MockProvider; the judge suite uses MockProvider too (no spend).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUBRIC_DIMENSIONS, type JudgeOutput } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import { evalCases, evalRuns, evalSuiteRuns } from "../db/schema.js";
import { getRunDetail } from "../api/queries/runs.js";
import { rejectRun, reviewHunk } from "../feedback/review.js";
import { acceptRule } from "../feedback/rules.js";
import { CTA_ADDITION, hunkIds, reviewDraft, runToApproval } from "../feedback/test-support.js";
import { MockProvider } from "../llm/mock.js";
import { transition } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { runEvalSuite } from "./runner.js";

const db = getDb();
const fixtures: SeededFixture[] = [];

afterAll(async () => {
  for (const fx of fixtures) await cleanupFixture(db, fx.workspaceId);
  await closeDb();
});

function judgeLlm(verdict: "accept" | "revise" | "reject"): MockProvider {
  const out: JudgeOutput = {
    scores: RUBRIC_DIMENSIONS.map((dimension) => ({ dimension, score: 3, justification: "x" })),
    hunkVerdicts: [{ hunkIndex: 0, verdict, reasonCode: verdict === "accept" ? null : "off_brand_voice", note: "salesy CTA in an explainer" }],
    failureModes: [],
    critique: "x",
  };
  return new MockProvider({ responses: { JudgeOutput: out } });
}

async function setStoredPassed(runId: string, passed: boolean): Promise<void> {
  // Simulates a verdict recorded by an older gate version (the row belongs to this test's throwaway workspace).
  await db.update(evalRuns).set({ passed }).where(eq(evalRuns.refreshRunId, runId));
}

describe("runEvalSuite (all suites)", () => {
  let fx: SeededFixture;
  let runId: string;
  let ids: string[];
  let claimCaseId: string;
  let voiceCaseId: string;

  beforeAll(async () => {
    fx = await seedFixture(db);
    fixtures.push(fx);
    runId = await runToApproval(db, fx, { trigger: "m1_eval" });
    ids = await hunkIds(db, runId);
    const claim = await reviewHunk(db, { runId, hunkId: ids[0]!, action: "reject", reason: "unverified_claim" });
    // The rule takes effect after approval while the run waits to publish.
    const review = (await getRunDetail(db, runId)).hunks[0]!.exception!;
    await reviewHunk(db, { runId, hunkId: ids[0]!, action: "approve",
      confirmation: { fingerprint: review.fingerprint, reason: "Reviewed the supporting source in this fixture." } });
    await acceptRule(db, claim.rule!.id);
    claimCaseId = claim.evalCase!.id;
    const voice = await reviewHunk(db, { runId, hunkId: ids[3]!, action: "reject", reason: "off_brand_voice", note: `never "${CTA_ADDITION.slice(0, 21)}"` });
    voiceCaseId = voice.evalCase!.id;
  });

  it("runs every suite, persists the result and reports per-suite outcomes", async () => {
    const llm = judgeLlm("revise");
    const res = await runEvalSuite(db, fx.workspaceId, { llm, trigger: "test" });
    expect(res.suites).toEqual(["invariants", "negative_controls", "regressions", "golden", "judge"]);
    expect(res.runIds).toEqual([runId]);

    // invariants: the approved hunk now violates the accepted banned claim.
    expect(res.summary.invariants).toMatchObject({ passed: false, runs: 1, approvedViolations: 1 });
    const inv = res.results.invariants![0]!;
    expect(inv.hunks.find((h) => h.hunkId === ids[0])).toMatchObject({
      reviewStatus: "approved",
      storedPassed: true,
      passed: false,
      failedChecks: ["banned_claims"],
    });
    expect(inv.hunks.map((h) => h.hunkId)).not.toContain(ids[3]); // rejected hunks are not re-checked
    expect(inv.hunks.find((h) => h.hunkId === ids[4])).toMatchObject({ reviewStatus: "pending", passed: false, failedChecks: ["internal_links_preserved"] });

    // negative controls: every injected corruption is caught on the real persisted hunks.
    expect(res.summary.negative_controls).toMatchObject({ passed: true, missed: [] });
    const nc = res.results.negative_controls!;
    expect(nc.overall.attempts).toBeGreaterThanOrEqual(12);
    expect(nc.overall.detected).toBe(nc.overall.attempts);
    expect(nc.baselineRealViolations).toBe(1); // the drafted link drop (hunk 4) — a real violation, not a false positive

    // regressions: accepted banned claim caught; voice guideline needs the judge.
    expect(res.summary.regressions).toMatchObject({ passed: true, cases: 2, caught_deterministically: 1, needs_judge: 1, not_caught: 0 });
    const byCase = new Map(res.results.regressions!.map((r) => [r.caseId, r]));
    expect(byCase.get(claimCaseId)).toMatchObject({ status: "caught_deterministically", ruleStatus: "accepted", expectedCheck: "banned_claims" });
    expect(byCase.get(voiceCaseId)).toMatchObject({ status: "needs_judge", ruleStatus: "pending", expectedCheck: null });

    // golden: the m1_eval run's case is re-gated with the current gate (it failed then and fails now).
    expect(res.summary.golden).toMatchObject({ passed: true, cases: 1, meetingExpectation: 0, loosened: 0 });
    const golden = res.results.golden![0]!;
    expect(golden).toMatchObject({ status: "ok", runId, storedPassed: false, gatePassed: false, change: "unchanged", judgeRejects: 1, ungroundedClaims: 1 });
    expect(golden.gateReasons).toContain("judge rejected 1 hunk(s): #2");

    // judge: only the case the deterministic layer cannot catch is re-judged (one MockProvider call).
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.prompt).toContain(CTA_ADDITION);
    expect(res.summary.judge).toMatchObject({ passed: true, judged: 1, caught: 1, skippedDeterministic: 1 });
    expect(res.results.judge!.find((j) => j.caseId === voiceCaseId)).toMatchObject({ status: "judged", verdict: "revise", caught: true });

    expect(res.passed).toBe(false); // the invariants suite failed
    const [row] = await db.select().from(evalSuiteRuns).where(eq(evalSuiteRuns.id, res.id));
    expect(row).toMatchObject({ workspaceId: fx.workspaceId, trigger: "test", passed: false, suites: res.suites });
    expect((row!.summary as Record<string, { passed: boolean }>).regressions!.passed).toBe(true);
  });

  it("a judge that accepts a rejected regression fails the judge suite", async () => {
    const res = await runEvalSuite(db, fx.workspaceId, { suites: ["judge"], llm: judgeLlm("accept"), trigger: "test" });
    expect(res.summary.judge).toMatchObject({ passed: false, judged: 1, caught: 0 });
    expect(res.passed).toBe(false);
  });

  it("the judge suite is skipped (not failed) without an llm; defaults exclude it", async () => {
    const skipped = await runEvalSuite(db, fx.workspaceId, { suites: ["judge", "regressions"], trigger: "test" });
    expect(skipped.summary.judge).toMatchObject({ passed: true, skipped: expect.stringContaining("no LLM provider") });
    expect(skipped.passed).toBe(true);
    const defaults = await runEvalSuite(db, fx.workspaceId, { suites: undefined, trigger: "test" });
    expect(defaults.suites).toEqual(["invariants", "negative_controls", "regressions", "golden"]);
  });

  it("golden: a verdict that was 'passed' under an older gate and fails now is reported as tightened", async () => {
    await setStoredPassed(runId, true);
    const res = await runEvalSuite(db, fx.workspaceId, { suites: ["golden"], trigger: "test" });
    expect(res.results.golden![0]).toMatchObject({ storedPassed: true, gatePassed: false, change: "tightened" });
    expect(res.summary.golden).toMatchObject({ passed: true, tightened: 1 });
  });

  it("runIds restricts the run set and reports ids outside the workspace", async () => {
    const stranger = crypto.randomUUID();
    const res = await runEvalSuite(db, fx.workspaceId, { suites: ["invariants"], runIds: [runId, stranger], trigger: "test" });
    expect(res.runIds).toEqual([runId]);
    expect(res.summary.invariants).toMatchObject({ runs: 1, missingRunIds: [stranger] });
  });
});

describe("runEvalSuite invariants on a published run", () => {
  it("flags live (published) copy that a rule accepted later now bans; unshipped pending hunks are ignored", async () => {
    const fx = await seedFixture(db);
    fixtures.push(fx);
    const runId = await runToApproval(db, fx);
    const ids = await hunkIds(db, runId);
    const rejected = await reviewHunk(db, { runId, hunkId: ids[0]!, action: "reject", reason: "unverified_claim" });
    // The reviewer changes their mind and ships the hunk anyway (with the clean date fix); the run goes live.
    const review = (await getRunDetail(db, runId)).hunks[0]!.exception!;
    await reviewHunk(db, { runId, hunkId: ids[0]!, action: "approve",
      confirmation: { fingerprint: review.fingerprint, reason: "Reviewed the supporting source in this fixture." } });
    await reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve" });
    await transition(db, runId, "awaiting_approval", "publishing", { publishAdapter: "github_pr" });
    await transition(db, runId, "publishing", "published");

    const before = await runEvalSuite(db, fx.workspaceId, { suites: ["invariants"], trigger: "test" });
    expect(before.results.invariants![0]!.hunks.map((h) => h.hunkId)).toEqual([ids[0], ids[1]]);
    expect(before.summary.invariants).toMatchObject({ passed: true, approvedViolations: 0 });

    await acceptRule(db, rejected.rule!.id);
    const after = await runEvalSuite(db, fx.workspaceId, { suites: ["invariants"], trigger: "test" });
    expect(after.results.invariants![0]).toMatchObject({ state: "published", passed: false });
    expect(after.results.invariants![0]!.hunks[0]).toMatchObject({ hunkId: ids[0], failedChecks: ["banned_claims"] });
    expect(after.summary.invariants).toMatchObject({ passed: false, approvedViolations: 1 });
  });
});

it("records an empty workspace as untested without a passing suite run", async () => {
  const fx = await seedFixture(db);
  fixtures.push(fx);
  const res = await runEvalSuite(db, fx.workspaceId, { trigger: "test" });
  expect(res.passed).toBe(false);
  expect(Object.values(res.summary).every((s) => !!s.skipped)).toBe(true);
  expect(res.costUsd).toBe(0);
  const [saved] = await db.select().from(evalSuiteRuns).where(eq(evalSuiteRuns.id, res.id));
  expect(saved?.passed).toBe(false);
});

describe("runEvalSuite golden + rejectRun regression on a clean run", () => {
  it("a clean draft passes; a stored fail that now passes is a loosened gate and fails the suite", async () => {
    const fx = await seedFixture(db);
    fixtures.push(fx);
    const clean = reviewDraft(fx.site);
    const draft = { ...clean, hunks: [clean.hunks[1]!] };
    const judge: JudgeOutput = {
      scores: RUBRIC_DIMENSIONS.map((dimension) => ({ dimension, score: 4, justification: "x" })),
      hunkVerdicts: [{ hunkIndex: 0, verdict: "accept", reasonCode: null, note: "ok" }],
      failureModes: [],
      critique: "x",
    };
    const runId = await runToApproval(db, fx, { trigger: "m1_eval", draft, claims: { claims: [] }, judge });
    const first = await runEvalSuite(db, fx.workspaceId, { suites: ["golden", "invariants"], trigger: "test" });
    expect(first.results.golden![0]).toMatchObject({ storedPassed: true, gatePassed: true, meetsExpectation: true, change: "unchanged" });
    expect(first.passed).toBe(true);

    await setStoredPassed(runId, false);
    const second = await runEvalSuite(db, fx.workspaceId, { suites: ["golden"], trigger: "test" });
    expect(second.results.golden![0]).toMatchObject({ change: "loosened" });
    expect(second.summary.golden).toMatchObject({ passed: false, loosened: 1 });

    // A whole-run rejection also feeds the regression suite (scope "run").
    const rejected = await rejectRun(db, runId, { reason: "wrong_intent", note: "keep it an explainer" });
    const cases = await db.select().from(evalCases).where(and(eq(evalCases.workspaceId, fx.workspaceId), eq(evalCases.kind, "regression")));
    expect(cases.map((c) => c.id)).toEqual([rejected.evalCase.id]);
    const res = await runEvalSuite(db, fx.workspaceId, { suites: ["regressions"], trigger: "test" });
    expect(res.results.regressions).toEqual([expect.objectContaining({ caseId: rejected.evalCase.id, status: "needs_judge", ruleStatus: "pending" })]);
  });
});
