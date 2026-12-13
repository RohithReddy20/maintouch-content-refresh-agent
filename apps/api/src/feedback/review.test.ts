/**
 * Rejection-to-rule loop against the real local Postgres. Every describe block seeds its OWN throwaway workspace
 * (refresh/test-fixtures.ts) and drives real runs through the pipeline with MockProvider; nothing here reads or writes
 * the seeded maintouch.com workspace, and every row is deleted by workspace id in afterAll.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { brandFacts, brandProfiles, evalCases, proposedRules, refreshHunks, refreshRuns } from "../db/schema.js";
import { EventSubscriber, type EventEnvelope } from "../events/bus.js";
import { getRunDetail } from "../api/queries/runs.js";
import { runEvalSuite } from "../evals/runner.js";
import { factsProfileIdOf, loadRefreshContext } from "../refresh/context.js";
import { transition } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { ReviewError } from "./errors.js";
import { RegressionCaseInputSchema, RegressionExpectationSchema } from "./regression.js";
import { bulkApprove, NO_JUDGE_VERDICT_REASON, REJECTED_HUNK_REASON, rejectRun, reviewHunk, runApprovalEligibility } from "./review.js";
import { effectiveHunks, previewRun, publishPreconditions, publishRun } from "../publish/service.js";
import { acceptRule, dismissRule } from "./rules.js";
import { CLAIM_SENTENCE, CTA_ADDITION, hunkIds, linkSentence, reviewJudge, runToApproval, TARGET_PATH, VISIBILITY_SENTENCE } from "./test-support.js";

const db = getDb();
const fixtures: SeededFixture[] = [];

async function seed(): Promise<SeededFixture> {
  const fx = await seedFixture(db);
  fixtures.push(fx);
  return fx;
}

afterAll(async () => {
  for (const fx of fixtures) await cleanupFixture(db, fx.workspaceId);
  await closeDb();
});

async function expectReviewError(p: Promise<unknown>, status: number): Promise<ReviewError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ReviewError);
  expect((err as ReviewError).status).toBe(status);
  return err as ReviewError;
}

async function hunkRow(id: string) {
  const [row] = await db.select().from(refreshHunks).where(eq(refreshHunks.id, id));
  return row!;
}

async function profiles(workspaceId: string) {
  return db.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, workspaceId)).orderBy(asc(brandProfiles.version));
}

async function waitFor(events: EventEnvelope[], pred: (e: EventEnvelope) => boolean, ms = 3000): Promise<EventEnvelope | undefined> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const hit = events.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  return undefined;
}

describe("loop: unverified_claim → banned claim → new profile version → regression caught → new run blocked", () => {
  let fx: SeededFixture;
  let runId: string;
  let ids: string[];

  beforeAll(async () => {
    fx = await seed();
    runId = await runToApproval(db, fx);
    ids = await hunkIds(db, runId);
  });

  it("closes the loop end to end", async () => {
    const subscriber = new EventSubscriber();
    const events: EventEnvelope[] = [];
    await subscriber.subscribe(fx.workspaceId, (e) => events.push(e));
    try {
      // 1. Reject the hunk carrying the ungrounded statistic.
      const res = await reviewHunk(db, { runId, hunkId: ids[0]!, action: "reject", reason: "unverified_claim", note: "no source for this number" });
      expect(res.hunk).toMatchObject({ reviewStatus: "rejected", rejectionReason: "unverified_claim", rejectionNote: "no source for this number" });

      // 2. Exactly one pending rule with a concrete, machine-applicable payload…
      const rules = await db.select().from(proposedRules).where(eq(proposedRules.workspaceId, fx.workspaceId));
      expect(rules).toHaveLength(1);
      const rule = rules[0]!;
      expect(rule).toMatchObject({
        id: res.rule!.id,
        status: "pending",
        reasonCode: "unverified_claim",
        ruleType: "banned_claim",
        sourceHunkId: ids[0],
        sourceRunId: runId,
        reviewerNote: "no source for this number",
        rulePayload: { op: "add_banned_claim", pattern: CLAIM_SENTENCE },
      });

      // …and one regression eval case, linked both ways, in the contract shape.
      const cases = await db.select().from(evalCases).where(and(eq(evalCases.workspaceId, fx.workspaceId), eq(evalCases.kind, "regression")));
      expect(cases).toHaveLength(1);
      const evalCase = cases[0]!;
      expect(rule.evalCaseId).toBe(evalCase.id);
      expect(evalCase).toMatchObject({ source: "rejection", name: `unverified_claim · ${TARGET_PATH}#what-is-answer-engine-optimization`, refreshRunId: runId, hunkId: ids[0], pageId: fx.targetPageId });
      const input = RegressionCaseInputSchema.parse(evalCase.input);
      expect(input).toMatchObject({ scope: "hunk", runId, hunkId: ids[0], pageUrl: fx.site.urls.target, anchor: "what-is-answer-engine-optimization", changeType: "add_aeo_answer" });
      expect(input.proposedText).toContain(CLAIM_SENTENCE);
      expect(input.claims.map((c) => [c.claim, c.status, c.hunkIndex])).toEqual([[CLAIM_SENTENCE, "ungrounded", 0]]);
      expect(RegressionExpectationSchema.parse(evalCase.expectation)).toEqual({
        verdict: "reject",
        reasonCode: "unverified_claim",
        ruleId: rule.id,
        deterministicCheck: "banned_claims",
        forbiddenSubstrings: [CLAIM_SENTENCE],
      });

      // Events are delivered on commit.
      expect(await waitFor(events, (e) => e.type === "rule.proposed" && e.ruleId === rule.id)).toBeDefined();
      expect(await waitFor(events, (e) => e.type === "hunk.reviewed" && e.hunkId === ids[0] && e.status === "rejected")).toBeDefined();

      // 3. Before the rule is accepted the current profile does not catch a replay.
      const before = await runEvalSuite(db, fx.workspaceId, { suites: ["regressions"], trigger: "test" });
      expect(before.results.regressions!.map((r) => [r.caseId, r.status, r.ruleStatus])).toEqual([[evalCase.id, "not_caught", "pending"]]);
      expect(before.summary.regressions).toMatchObject({ passed: true, not_caught: 1, awaitingRuleDecision: 1 });

      // 4. Accept → version 2 active with the banned claim, version 1 inactive, facts still resolvable.
      const accepted = await acceptRule(db, rule.id);
      expect(accepted.profile.version).toBe(2);
      expect(accepted.rule).toMatchObject({ status: "accepted", appliedProfileId: accepted.profile.id });
      expect(accepted.rule.decidedAt).toBeInstanceOf(Date);
      const versions = await profiles(fx.workspaceId);
      expect(versions.map((p) => [p.version, p.active])).toEqual([
        [1, false],
        [2, true],
      ]);
      const v2 = versions[1]!;
      expect(v2.profile.bannedClaims).toContain(CLAIM_SENTENCE);
      expect(v2.factsProfileId).toBe(fx.profileId);
      expect(v2.changeNote).toContain(rule.id);
      const facts = await db.select().from(brandFacts).where(eq(brandFacts.brandProfileId, factsProfileIdOf(v2)));
      expect(facts.map((f) => f.id)).toEqual([fx.factId]);
      expect(await waitFor(events, (e) => e.type === "rule.decided" && e.ruleId === rule.id && e.status === "accepted")).toBeDefined();

      // 5. The regression replay is now caught by invariant 5.
      const after = await runEvalSuite(db, fx.workspaceId, { suites: ["regressions"], trigger: "test" });
      expect(after.results.regressions).toEqual([
        expect.objectContaining({ caseId: evalCase.id, status: "caught_deterministically", ruleStatus: "accepted", caughtBy: ["banned_claims"], profileVersion: 2 }),
      ]);
      expect(after.summary.regressions).toMatchObject({ passed: true, caught_deterministically: 1, acceptedRuleMisses: 0 });
    } finally {
      await subscriber.close();
    }
  });

  it("a NEW run on the same page that repeats the claim now fails invariant banned_claims", async () => {
    await transition(db, runId, "awaiting_approval", "rejected", { reviewNote: "superseded by test" });
    const newRun = await runToApproval(db, fx);
    const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, newRun));
    const active = (await profiles(fx.workspaceId)).find((p) => p.active)!;
    expect(run!.brandProfileId).toBe(active.id);
    const ctx = await loadRefreshContext(db, newRun);
    expect(ctx.facts.map((f) => f.id)).toEqual([fx.factId]);
    const [h0] = await db
      .select()
      .from(refreshHunks)
      .where(and(eq(refreshHunks.refreshRunId, newRun), eq(refreshHunks.ordinal, 0)));
    expect(h0!.proposedText).toContain(CLAIM_SENTENCE);
    expect(h0!.invariantsPassed).toBe(false);
    expect(h0!.invariantViolations).toContain("banned_claims");
    // bulk approval refuses it for the banned claim too
    const bulk = await bulkApprove(db, newRun, { hunkIds: [h0!.id] });
    expect(bulk.refused[0]!.reasons.join(" ")).toContain("banned_claims");
  });
});

describe("loop: locked_cta_touched → section lock → replay caught by locked_content_untouched", () => {
  it("locks the section the CTA was added to and catches a replay", async () => {
    const fx = await seed();
    const runId = await runToApproval(db, fx);
    const ids = await hunkIds(db, runId);
    const res = await reviewHunk(db, { runId, hunkId: ids[3]!, action: "reject", reason: "locked_cta_touched" });
    expect(res.rule).toMatchObject({
      ruleType: "locked_section",
      rulePayload: {
        op: "add_locked_section",
        path: TARGET_PATH,
        anchor: "measuring-aeo-visibility",
        reason: "locked_cta_touched: Adds a free-trial CTA to an editorial section.",
      },
    });
    expect(RegressionExpectationSchema.parse(res.evalCase!.expectation).deterministicCheck).toBe("locked_content_untouched");
    const input = RegressionCaseInputSchema.parse(res.evalCase!.input);
    expect(input.proposedText).toBe(`${VISIBILITY_SENTENCE} ${CTA_ADDITION}`);

    const before = await runEvalSuite(db, fx.workspaceId, { suites: ["regressions"], trigger: "test" });
    expect(before.results.regressions![0]!.status).toBe("not_caught");

    await reviewHunk(db, { runId, hunkId: ids[3]!, action: "approve" });
    expect((await publishPreconditions(db, runId)).ok).toBe(true);
    const accepted = await acceptRule(db, res.rule!.id);
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[3]!, action: "approve" }), 422);
    expect((await publishPreconditions(db, runId)).problems.join(" ")).toContain("locked_content_untouched");
    expect((await previewRun(db, runId, "github_pr")).ok).toBe(false);
    await transition(db, runId, "awaiting_approval", "publishing");
    await expect(publishRun(db, runId, { adapterType: "github_pr" })).rejects.toThrow(/locked_content_untouched/);
    const active = (await profiles(fx.workspaceId)).find((p) => p.active)!;
    expect(active.id).toBe(accepted.profile.id);
    expect(active.profile.lockedSections).toEqual([
      { path: TARGET_PATH, anchor: "measuring-aeo-visibility", reason: "locked_cta_touched: Adds a free-trial CTA to an editorial section." },
    ]);

    const after = await runEvalSuite(db, fx.workspaceId, { suites: ["regressions"], trigger: "test" });
    expect(after.results.regressions![0]).toMatchObject({ status: "caught_deterministically", caughtBy: ["locked_content_untouched"] });
    expect(after.results.regressions![0]!.detail).toContain('edits locked section "measuring-aeo-visibility"');
  });
});

describe("reviewHunk / acceptRule / dismissRule semantics", () => {
  let fx: SeededFixture;
  let runId: string;
  let ids: string[];

  beforeAll(async () => {
    fx = await seed();
    runId = await runToApproval(db, fx);
    ids = await hunkIds(db, runId);
  });

  it("approve stores approved", async () => {
    const res = await reviewHunk(db, { runId, hunkId: ids[2]!, action: "approve" });
    expect(res.hunk.reviewStatus).toBe("approved");
    expect((await hunkRow(ids[2]!)).reviewStatus).toBe("approved");
  });

  it("a valid edit is stored as edited; a new ungrounded number comes back as a warning", async () => {
    const editedText = "Many marketing teams still rely on manual content audits, and 72% of them miss decaying pages.";
    const res = await reviewHunk(db, { runId, hunkId: ids[1]!, action: "edit", editedText });
    expect(res.hunk).toMatchObject({ reviewStatus: "edited", editedText });
    expect(res.invariantReport!.hunkPassed).toEqual([true]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings![0]).toMatchObject({ kind: "ungrounded_number" });
    expect(res.warnings![0]!.sentence).toContain("72%");
    expect((await effectiveHunks(db, runId)).hunkIds).not.toContain(ids[1]);
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve" }), 409);
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve", editedText: editedText + " stale" }), 409);
    const signoff = (await getRunDetail(db, runId)).hunks[1]!.exception!;
    expect(signoff.required).toBe(true);
    expect(signoff.concerns[0]?.text).toContain("72%");
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve", editedText }), 409);
    const confirmation = { fingerprint: signoff.fingerprint, reason: "I checked the internal study." };
    await reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve", editedText, confirmation });
    expect((await effectiveHunks(db, runId)).hunks[0]?.proposedText).toBe(editedText);
    const signed = (await getRunDetail(db, runId)).hunks[1]!;
    expect(signed.exception?.receipt?.reason).toBe(confirmation.reason);
    expect(signed.claims).toEqual([]);
    const changed = editedText.replace("72%", "71%");
    await reviewHunk(db, { runId, hunkId: ids[1]!, action: "edit", editedText: changed });
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve", editedText: changed, confirmation }), 409);
    expect((await effectiveHunks(db, runId)).hunkIds).not.toContain(ids[1]);
  });

  it("an edit that drops an internal link is refused with 422 + the invariant report; the hunk is unchanged", async () => {
    const err = await expectReviewError(
      reviewHunk(db, { runId, hunkId: ids[4]!, action: "edit", editedText: "New to the topic? Read the SEO fundamentals guide first." }),
      422,
    );
    const details = err.details as { failedChecks: string[]; invariantReport: { hunkPassed: boolean[] } };
    expect(details.failedChecks).toEqual(["internal_links_preserved"]);
    expect(details.invariantReport.hunkPassed).toEqual([false]);
    expect((await hunkRow(ids[4]!)).reviewStatus).toBe("pending");

    // Keeping the link fixes the drafter's link drop: the edit is accepted.
    const fixed = linkSentence(fx.site).replace("If you are new to the topic, start", "New to the topic? Start");
    const ok = await reviewHunk(db, { runId, hunkId: ids[4]!, action: "edit", editedText: fixed });
    expect(ok.hunk).toMatchObject({ reviewStatus: "edited", editedText: fixed });
    expect(ok.warnings).toEqual([]);
  });

  it("input errors: reject without a reason → 400, edit without text → 400, unknown hunk → 404, unknown run → 404", async () => {
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[3]!, action: "reject" }), 400);
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[3]!, action: "edit", editedText: "  " }), 400);
    await expectReviewError(reviewHunk(db, { runId, hunkId: crypto.randomUUID(), action: "approve" }), 404);
    await expectReviewError(reviewHunk(db, { runId: crypto.randomUUID(), hunkId: ids[3]!, action: "approve" }), 404);
    expect(await db.select().from(proposedRules).where(eq(proposedRules.workspaceId, fx.workspaceId))).toHaveLength(0);
  });

  it("rejecting twice → 409; dismiss → dismissed; dismiss/accept again → 409", async () => {
    const res = await reviewHunk(db, { runId, hunkId: ids[3]!, action: "reject", reason: "off_brand_voice", note: 'we never say "Start your free trial"' });
    expect(res.rule).toMatchObject({ ruleType: "voice_guideline", status: "pending" });
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[3]!, action: "reject", reason: "off_brand_voice" }), 409);
    const dismissed = await dismissRule(db, res.rule!.id);
    expect(dismissed).toMatchObject({ status: "dismissed", appliedProfileId: null });
    expect(dismissed.decidedAt).toBeInstanceOf(Date);
    await expectReviewError(dismissRule(db, res.rule!.id), 409);
    await expectReviewError(acceptRule(db, res.rule!.id), 409);
    await expectReviewError(acceptRule(db, crypto.randomUUID()), 404);
    expect((await profiles(fx.workspaceId)).map((p) => p.version)).toEqual([1]);
  });

  it("double accept → 409, and two concurrent accepts create exactly one profile version", async () => {
    const res = await reviewHunk(db, { runId, hunkId: ids[0]!, action: "reject", reason: "unverified_claim" });
    const outcomes = await Promise.allSettled([acceptRule(db, res.rule!.id), acceptRule(db, res.rule!.id)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected")!;
    expect(failed.reason).toBeInstanceOf(ReviewError);
    expect((failed.reason as ReviewError).status).toBe(409);
    await expectReviewError(acceptRule(db, res.rule!.id), 409);
    expect((await profiles(fx.workspaceId)).map((p) => [p.version, p.active])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it("reviews on a run that is not awaiting_approval → 409", async () => {
    await transition(db, runId, "awaiting_approval", "rejected");
    await expectReviewError(reviewHunk(db, { runId, hunkId: ids[2]!, action: "approve" }), 409);
    await expectReviewError(bulkApprove(db, runId), 409);
    await expectReviewError(rejectRun(db, runId, { reason: "wrong_intent" }), 409);
  });
});

describe("bulkApprove gate", () => {
  let fx: SeededFixture;
  let runId: string;
  let ids: string[];

  beforeAll(async () => {
    fx = await seed();
    runId = await runToApproval(db, fx);
    ids = await hunkIds(db, runId);
  });

  it("refuses ungrounded / invariant-failing / judge-reject hunks with reasons and approves the clean ones", async () => {
    // The inbox badge (runApprovalEligibility) and bulkApprove share one gate: same verdicts, same reasons.
    const badge = await runApprovalEligibility(db, runId);
    expect([...badge.keys()]).toEqual(ids);
    expect([...badge.values()].map((e) => e.eligible)).toEqual([false, true, false, false, false]);
    const res = await bulkApprove(db, runId);
    for (const r of res.refused) expect(r.reasons).toEqual(badge.get(r.hunkId)!.reasons);
    expect(res.approved.every((id) => badge.get(id)!.eligible)).toBe(true);
    expect(res.approved).toEqual([ids[1]]);
    expect(res.overridden).toEqual([]);
    expect(res.refused.map((r) => r.hunkId)).toEqual([ids[0], ids[2], ids[3], ids[4]]);
    const reasons = Object.fromEntries(res.refused.map((r) => [r.hunkId, r.reasons.join(" | ")]));
    expect(reasons[ids[3]!]).toContain('judge verdict "revise"');
    expect(reasons[ids[0]!]).toContain(`1 ungrounded claim(s): "${CLAIM_SENTENCE}"`);
    expect(reasons[ids[2]!]).toBe('judge verdict "reject" (too_aggressive): Rewrites a sentence that was already fine.');
    expect(reasons[ids[4]!]).toBe("invariants failed: internal_links_preserved");
    const statuses = await db.select({ id: refreshHunks.id, s: refreshHunks.reviewStatus }).from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
    expect(statuses.map((s) => s.s)).toEqual(["pending", "approved", "pending", "pending", "pending"]);
  });

  it("non-pending and foreign hunk ids are refused", async () => {
    const stranger = crypto.randomUUID();
    const res = await bulkApprove(db, runId, { hunkIds: [ids[1]!, stranger] });
    expect(res.approved).toEqual([]);
    expect(res.refused).toEqual([
      { hunkId: ids[1], reasons: ["hunk is already approved"] },
      { hunkId: stranger, reasons: [`hunk is not part of run ${runId}`] },
    ]);
  });

  it("declines legacy attempts to bypass bulk restrictions", async () => {
    await expectReviewError(bulkApprove(db, runId, { override: true }), 400);
  });
});

describe("approval eligibility: a missing judge verdict is not clean", () => {
  it("refuses a hunk the judge output has no verdict for (badge and bulk agree)", async () => {
    const fx = await seed();
    const judge = reviewJudge();
    judge.hunkVerdicts = judge.hunkVerdicts.filter((v) => v.hunkIndex !== 1);
    const runId = await runToApproval(db, fx, { judge });
    const ids = await hunkIds(db, runId);

    const badge = await runApprovalEligibility(db, runId);
    expect(badge.get(ids[1]!)).toEqual({ eligible: false, reasons: [NO_JUDGE_VERDICT_REASON] });
    expect(badge.get(ids[3]!)!.eligible).toBe(false);
    const res = await bulkApprove(db, runId, { hunkIds: [ids[1]!, ids[3]!] });
    expect(res.approved).toEqual([]);
    expect(res.refused).toEqual([1, 3].map((i) => ({ hunkId: ids[i], reasons: badge.get(ids[i]!)!.reasons })));
  });

  it("covers every hunk in any run state: rejected hunks leave the shipping set, approved ones keep their content verdict", async () => {
    const fx = await seed();
    const runId = await runToApproval(db, fx);
    const ids = await hunkIds(db, runId);
    await reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve" });
    await reviewHunk(db, { runId, hunkId: ids[4]!, action: "reject", reason: "too_aggressive" });
    await transition(db, runId, "awaiting_approval", "rejected");

    const badge = await runApprovalEligibility(db, runId);
    expect([...badge.keys()]).toEqual(ids);
    expect(badge.get(ids[1]!)).toEqual({ eligible: true, reasons: [] });
    expect(badge.get(ids[4]!)).toEqual({ eligible: false, reasons: [REJECTED_HUNK_REASON] });
    expect(badge.get(ids[0]!)!.reasons).toContain(`1 ungrounded claim(s): "${CLAIM_SENTENCE}"`);
    await expectReviewError(runApprovalEligibility(db, crypto.randomUUID()), 404);
  });
});

describe("rejectRun", () => {
  it("rejects the run + pending hunks and records one run-level rule and regression case", async () => {
    const fx = await seed();
    const runId = await runToApproval(db, fx);
    const ids = await hunkIds(db, runId);
    await reviewHunk(db, { runId, hunkId: ids[1]!, action: "approve" });
    await expectReviewError(rejectRun(db, runId, { reason: "nope" as never }), 400);

    const res = await rejectRun(db, runId, { reason: "unverified_claim", note: "Too many unsourced numbers" });
    expect(res.rejectedHunkIds).toEqual([ids[0], ids[2], ids[3], ids[4]]);
    const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
    expect(run).toMatchObject({ state: "rejected", reviewNote: "Too many unsourced numbers" });
    expect(run!.reviewedAt).toBeInstanceOf(Date);
    expect(run!.completedAt).toBeInstanceOf(Date);
    const rows = await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
    expect(rows.map((r) => [r.reviewStatus, r.rejectionReason])).toEqual([
      ["rejected", "unverified_claim"],
      ["approved", null],
      ["rejected", "unverified_claim"],
      ["rejected", "unverified_claim"],
      ["rejected", "unverified_claim"],
    ]);

    // The representative hunk is the one with the ungrounded claim.
    expect(res.rule).toMatchObject({
      status: "pending",
      sourceRunId: runId,
      sourceHunkId: ids[0],
      evalCaseId: res.evalCase.id,
      rulePayload: { op: "add_banned_claim", pattern: CLAIM_SENTENCE },
      reviewerNote: "Too many unsourced numbers",
    });
    expect(RegressionCaseInputSchema.parse(res.evalCase.input)).toMatchObject({ scope: "run", hunkId: ids[0], note: "Too many unsourced numbers" });
    expect(RegressionExpectationSchema.parse(res.evalCase.expectation).ruleId).toBe(res.rule.id);
    expect(await db.select().from(proposedRules).where(eq(proposedRules.workspaceId, fx.workspaceId))).toHaveLength(1);

    await expectReviewError(rejectRun(db, runId, { reason: "unverified_claim" }), 409);
  });
});
