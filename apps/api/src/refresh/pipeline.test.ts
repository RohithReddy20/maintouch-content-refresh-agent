/**
 * End-to-end pipeline test on a throwaway workspace in the real local Postgres.
 * TEST ONLY: the LLM is a fake provider returning schema-valid canned objects (no network). It writes real
 * llm_cost_ledger rows through DbLedgerSink so cost attribution per run/step is exercised too.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DraftOutputSchema, RUBRIC_DIMENSIONS } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import {
  brandProfiles,
  claimVerifications,
  cmsPublications,
  evalCases,
  evalRuns,
  gscMetrics,
  llmCostLedger,
  pages,
  refreshHunks,
  runSteps,
  workspaces,
} from "../db/schema.js";
import { buildGoldenSet, writeGoldenSet } from "../evals/golden.js";
import { computeM1Metrics } from "../evals/metrics.js";
import { DbLedgerSink } from "../llm/ledger.js";
import type {
  GenerateStructuredOptions,
  LedgerSink,
  LlmCallMeta,
  LlmProvider,
  LlmResult,
  LlmUsage,
  ModelTier,
} from "../llm/types.js";
import { pagePriority } from "../worker/priority.js";
import { getRunDetail, getRunSteps } from "../api/queries/runs.js";
import { getCooldowns } from "../api/queries/signals.js";
import { disconnectGsc } from "../gsc/status.js";
import { GSC_DATA_LAG_DAYS, weekStarts } from "../gsc/windows.js";
import { changeFact } from "../feedback/facts.js";
import { startRun, crawlStep, prioritizeStep, draftStep, verifyClaimsStep, evaluateStep, executeRefreshRun } from "./pipeline.js";
import { PROMPT_VERSION, RUBRIC_VERSION } from "./prompts.js";
import { createRefreshRun, getRun } from "./state-machine.js";
import {
  AEO_PROMPT_TEXT,
  cannedClaims,
  cannedDraft,
  cannedJudge,
  cleanupFixture,
  seedFixture,
  type SeededFixture,
} from "./test-fixtures.js";

const COST: Partial<Record<LlmCallMeta["purpose"], number>> = { draft_hunks: 0.012, verify_claims: 0.004, judge: 0.03 };

interface FakeCall {
  purpose: LlmCallMeta["purpose"];
  tier: ModelTier;
  meta: LlmCallMeta;
  system?: string;
  cachedContext?: string;
  prompt: string;
}

/** TEST-ONLY fake LlmProvider: canned data per purpose, validated against the caller's schema. */
class FakeLlm implements LlmProvider {
  readonly name = "mock" as const;
  readonly calls: FakeCall[] = [];
  constructor(
    private readonly respond: (purpose: LlmCallMeta["purpose"]) => unknown,
    private readonly ledger: LedgerSink,
  ) {}

  async generateText(): Promise<LlmResult<string>> {
    throw new Error("FakeLlm.generateText is not used by the refresh pipeline");
  }

  async generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
    const tier = opts.tier ?? "standard";
    this.calls.push({ purpose: opts.meta.purpose, tier, meta: opts.meta, system: opts.system, cachedContext: opts.cachedContext, prompt: opts.prompt });
    const model = `fake-${tier}`;
    const usage: LlmUsage = {
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      costUsd: COST[opts.meta.purpose] ?? 0.001,
      costIsEstimate: true,
      latencyMs: 7,
    };
    const identity = { provider: "mock", engine: `fake:${model}`, model };
    try {
      const data = opts.schema.parse(this.respond(opts.meta.purpose));
      await this.ledger.record({ meta: opts.meta, ...identity, usage, success: true });
      return { data, rawText: JSON.stringify(data), provider: "mock", engine: identity.engine, model, usage };
    } catch (err) {
      await this.ledger.record({ meta: opts.meta, ...identity, usage, success: false, error: String(err) });
      throw err;
    }
  }
}

const db = getDb();
const ledger = new DbLedgerSink(db);
const NOW = new Date("2026-12-04T09:00:00Z");
let fx: SeededFixture;

beforeAll(async () => {
  fx = await seedFixture(db, { lastCrawledAt: new Date(NOW.getTime() - 2 * 3_600_000) });
});

afterAll(async () => {
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

function happyLlm(): FakeLlm {
  return new FakeLlm((purpose) => {
    if (purpose === "draft_hunks") return cannedDraft(fx.site, fx.factId);
    if (purpose === "verify_claims") return cannedClaims(fx.site, fx.factId);
    if (purpose === "judge") return cannedJudge(3);
    throw new Error(`unexpected purpose ${purpose}`);
  }, ledger);
}

it("does not send prior live ranking queries or saved GSC signals to a model after disconnect", async () => {
  const site = await seedFixture(db);
  try {
    await db.update(workspaces).set({ gscMode: "live_oauth", gscRefreshTokenEnc: "fixture" })
      .where(eq(workspaces.id, site.workspaceId));
    const privateQuery = "only in the original search snapshot";
    const runId = await createRefreshRun(db, { workspaceId: site.workspaceId, pageId: site.targetPageId, trigger: "manual",
      priorityBreakdown: { ...site.priority, gscSource: "live_oauth", strikingQueries: [{ query: privateQuery, position: 9, impressions: 100 }] },
    });
    await disconnectGsc(db, site.workspaceId, 0);
    const draft = cannedDraft(site.site, site.factId);
    draft.hunks[2]!.evidenceSignals = [`gsc:striking '${privateQuery}'`];
    const llm = new FakeLlm(purpose => {
      if (purpose === "draft_hunks") return draft;
      if (purpose === "verify_claims") return cannedClaims(site.site, site.factId);
      return cannedJudge(3);
    }, ledger);
    const result = await executeRefreshRun(db, llm, runId, { now: NOW, stepOptions: { baseDelayMs: 1 } });
    expect(result.state).toBe("awaiting_approval");
    expect(llm.calls).toHaveLength(3);
    expect(JSON.stringify(llm.calls)).not.toContain(privateQuery);
    const history = await getRunDetail(db, runId);
    expect(history.draft.inputs).toMatchObject({ searchSource: null, comparison: "none", strikingQueries: 0 });
    expect(history.priority.breakdown?.strikingQueries[0]?.query).toBe(privateQuery);
    expect(history.hunks[2]?.evidenceSignals.join(" ")).toContain(privateQuery);
  } finally {
    await cleanupFixture(db, site.workspaceId);
  }
});

describe("fact decisions between refresh steps", () => {
  it.each(["before drafting", "before verification", "before judging"])("honors a retirement %s on a pinned run", async when => {
    const site = await seedFixture(db);
    try {
      const runId = await createRefreshRun(db, {
        workspaceId: site.workspaceId, pageId: site.targetPageId, trigger: "manual",
      });
      const llm = new FakeLlm(purpose => {
        if (purpose === "draft_hunks") return cannedDraft(site.site, site.factId);
        if (purpose === "verify_claims") return cannedClaims(site.site, site.factId);
        return cannedJudge(3);
      }, ledger);
      const deps = { now: NOW, stepOptions: { baseDelayMs: 1 } };
      for (const step of [startRun, crawlStep, prioritizeStep]) await step(db, llm, runId, deps);
      const [source] = await db.select({ hash: pages.contentHash }).from(pages).where(eq(pages.id, site.platformPageId));
      const retire = () => changeFact(db, site.workspaceId, {
        profileId: site.profileId, factId: site.factId, sourceHash: source!.hash, retired: true, reason: "Remove outdated proof",
      });
      if (when === "before drafting") await retire();
      await draftStep(db, llm, runId, deps);
      if (when === "before verification") await retire();
      await verifyClaimsStep(db, llm, runId, deps);
      if (when === "before judging") await retire();
      await evaluateStep(db, llm, runId, deps);
      const firstExcluded = when === "before drafting" ? 0 : when === "before verification" ? 1 : 2;
      expect(llm.calls).toHaveLength(3);
      llm.calls.forEach((call, index) => {
        expect(call.cachedContext?.includes(site.factId)).toBe(index < firstExcluded);
      });
      const detail = await getRunDetail(db, runId);
      expect(detail.run.autoApprovable).toBe(false);
      expect(detail.draft.inputs?.facts).toBe(when === "before drafting" ? 0 : 1);
      expect(detail.hunks[0]?.approvalEligibility.retiredFact).toBe(true);
      expect(detail.hunks[0]?.claims.find(c => c.factId === site.factId)).toMatchObject({ status: "needs_review" });
      const [saved] = await db.select().from(claimVerifications)
        .where(and(eq(claimVerifications.refreshRunId, runId), eq(claimVerifications.factId, site.factId)));
      expect(saved?.status).toBe(when === "before judging" ? "verified" : "needs_review");
    } finally {
      await cleanupFixture(db, site.workspaceId);
    }
  });
});

describe("executeRefreshRun (happy path)", () => {
  let runId: string;
  let llm: FakeLlm;

  beforeAll(async () => {
    runId = await createRefreshRun(db, {
      workspaceId: fx.workspaceId,
      pageId: fx.targetPageId,
      trigger: "m1_eval",
      priorityScore: fx.priority.total,
      priorityBreakdown: fx.priority,
    });
    llm = happyLlm();
    const res = await executeRefreshRun(db, llm, runId, { now: NOW, stepOptions: { baseDelayMs: 1 } });
    expect(res).toEqual({ state: "awaiting_approval", error: null });
  });

  it("walks every state once with one succeeded run_steps row per step", async () => {
    const steps = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt));
    expect(steps.map((s) => [s.step, s.status, s.attempt])).toEqual([
      ["crawling", "succeeded", 1],
      ["prioritizing", "succeeded", 1],
      ["drafting", "succeeded", 1],
      ["verifying_claims", "succeeded", 1],
      ["evaluating", "succeeded", 1],
    ]);
    const drafting = steps[2]!.output as Record<string, unknown>;
    expect(drafting.inputs).toEqual({
      facts: 1, searchSource: "fixture_replay", comparison: "available", strikingQueries: 1, prompts: 1, answerSamples: 6,
    });
    expect(drafting.promptVersion).toBe(PROMPT_VERSION);
    expect((drafting.initialInvariantReport as { passed: boolean }).passed).toBe(true);
    expect((drafting.finalInvariantReport as { passed: boolean }).passed).toBe(true);
    expect((drafting.llm as { draft: { model: string } }).draft.model).toBe("fake-standard");
    expect(steps[2]!.costUsd).toBeCloseTo(0.012);
    expect(steps[4]!.costUsd).toBeCloseTo(0.03);
  });

  it("records base snapshot, revision hash, models, auto-approvability and the ledger total on the run", async () => {
    const run = await getRun(db, runId);
    const [page] = await db.select().from(pages).where(eq(pages.id, fx.targetPageId));
    expect(run.baseContentHash).toBe(page!.contentHash);
    expect(run.revisionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run.draftModel).toBe("fake-standard");
    expect(run.llmProvider).toBe("mock");
    expect(run.brandProfileId).toBe(fx.profileId);
    expect(run.autoApprovable).toBe(true);
    expect(run.totalCostUsd).toBeCloseTo(0.012 + 0.004 + 0.03);
    expect(run.startedAt).toBeInstanceOf(Date);
    expect(run.completedAt).toBeNull();
  });

  it("passes run/step attribution on every LLM call and uses a stronger tier for the judge", async () => {
    expect(llm.calls.map((c) => [c.purpose, c.tier])).toEqual([
      ["draft_hunks", "standard"],
      ["verify_claims", "standard"],
      ["judge", "strong"],
    ]);
    const steps = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId));
    const stepId = (name: string) => steps.find((s) => s.step === name)!.id;
    expect(llm.calls[0]!.meta).toEqual({ workspaceId: fx.workspaceId, refreshRunId: runId, runStepId: stepId("drafting"), purpose: "draft_hunks" });
    expect(llm.calls[1]!.meta.runStepId).toBe(stepId("verifying_claims"));
    expect(llm.calls[2]!.meta.runStepId).toBe(stepId("evaluating"));
    const ledgerRows = await db.select().from(llmCostLedger).where(eq(llmCostLedger.refreshRunId, runId));
    expect(ledgerRows.map((r) => r.purpose).sort()).toEqual(["draft_hunks", "judge", "verify_claims"]);
  });

  it("feeds the drafter real persisted signals: GSC fixture replay, AEO k/3, sections and fact ids", () => {
    const draft = llm.calls[0]!;
    expect(draft.prompt).toContain("GSC Fixture Replay");
    expect(draft.prompt).toContain(`Prompt: "${AEO_PROMPT_TEXT}"`);
    expect(draft.prompt).toContain("engine_a 1/3 [fixture:a]; engine_b 0/3 [fixture:b]");
    expect(draft.prompt).toContain("Today's date: 2026-12-04");
    expect(draft.prompt).toMatch(/Clicks: \d+ \(weeks 2026-10-05…/);
    expect(draft.cachedContext).toContain(`[fact:${fx.factId}]`);
    // The verifier sees the cited page verbatim.
    expect(llm.calls[1]!.prompt).toContain(`<cited_page url="${fx.site.urls.platform}" crawled="true">`);
  });

  it("persists hunks with ordinals, per-hunk invariant results and cannibalization conflicts", async () => {
    const hunks = await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
    expect(hunks.map((h) => [h.ordinal, h.changeType, h.invariantsPassed, h.invariantViolations])).toEqual([
      [0, "add_aeo_answer", true, []],
      [1, "update_date_refs", true, []],
      [2, "tighten_structure", true, []],
    ]);
    // Target query "answer engine optimization guide" overlaps the "Answer Engine Optimization Checklist" page.
    // Since prompt v2 that is a RUN-level conflict (drafting step output), not copied onto every hunk.
    expect(hunks.some((h) => h.cannibalization.some((c) => c.competingUrl === fx.site.urls.aeoChecklist))).toBe(false);
    const [drafting] = await db
      .select()
      .from(runSteps)
      .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, "drafting")));
    const out = drafting!.output as { cannibalization: { targetQueryConflicts: { competingUrl: string }[] } };
    expect(out.cannibalization.targetQueryConflicts.some((c) => c.competingUrl === fx.site.urls.aeoChecklist)).toBe(true);
    expect(hunks.every((h) => h.reviewStatus === "pending")).toBe(true);
  });

  it("persists finalized claims with real fact ids (fact: prefix tolerated) and verbatim page evidence", async () => {
    const claims = await db.select().from(claimVerifications).where(eq(claimVerifications.refreshRunId, runId));
    const byClaim = new Map(claims.map((c) => [c.claim, c]));
    const integration = byClaim.get("Acme integrates with HubSpot and Webflow")!;
    expect(integration.status).toBe("verified");
    expect(integration.factId).toBe(fx.factId);
    expect(integration.evidenceVerbatim).toBe(true);
    const capability = byClaim.get("Acme monitors existing pages and proposes small edits")!;
    expect(capability.status).toBe("verified");
    expect(capability.factId).toBeNull();
    expect(capability.sourceUrl).toBe(fx.site.urls.target);
    expect(claims.every((c) => c.verifierModel === "fake-standard")).toBe(true);
    expect(claims.some((c) => c.status === "ungrounded")).toBe(false);
  });

  it("persists the eval run (judge model, rubric version, gate) and a golden eval case", async () => {
    const [ev] = await db.select().from(evalRuns).where(eq(evalRuns.refreshRunId, runId));
    expect(ev).toBeDefined();
    expect(ev!.judgeModel).toBe("fake-strong");
    expect(ev!.rubricVersion).toBe(RUBRIC_VERSION);
    expect(ev!.overallScore).toBeCloseTo((4 * 5 + 5) / 6);
    expect(ev!.passed).toBe(true);
    expect(ev!.gateReasons).toEqual([]);
    expect(ev!.deterministicPassed).toBe(true);
    expect(ev!.invariantReport.passed).toBe(true);
    expect(ev!.claimSummary.ungrounded).toBe(0);
    expect(ev!.costUsd).toBeCloseTo(0.03);
    const [ec] = await db.select().from(evalCases).where(eq(evalCases.refreshRunId, runId));
    expect(ec!.id).toBe(ev!.evalCaseId);
    expect(ec!.kind).toBe("golden");
    expect(ec!.source).toBe("m1_golden");
    expect(ec!.input).toMatchObject({ pageUrl: fx.site.urls.target, sectionsTouched: expect.arrayContaining(["__intro"]) });
    expect(ec!.expectation).toMatchObject({ invariantsMustPass: true, maxUngroundedClaims: 0, minOverallScore: 3.5 });
  });

  it("is a no-op when resumed at the human gate", async () => {
    const before = llm.calls.length;
    expect(await executeRefreshRun(db, llm, runId, { now: NOW })).toEqual({ state: "awaiting_approval", error: null });
    expect(llm.calls.length).toBe(before);
  });

  it("builds a JSON-serializable golden set with per-hunk and whole-page diffs", async () => {
    const set = await buildGoldenSet(db, [runId]);
    expect(set.runCount).toBe(1);
    expect(set.provider).toBe("mock");
    expect(set.promptVersion).toBe(PROMPT_VERSION);
    const r = set.runs[0]!;
    expect(r.page).toMatchObject({ url: fx.site.urls.target, pageType: "blog", snapshotChangedSinceRun: false });
    expect(r.hunks).toHaveLength(3);
    expect(r.hunks[1]!.diff).toContain("-In 2024, most marketing teams");
    expect(r.hunks[1]!.diff).toContain("+Many marketing teams still rely");
    expect(r.pageDiff.appliedHunks).toEqual([0, 1, 2]);
    expect(r.pageDiff.applyErrors).toEqual([]);
    expect(r.pageDiff.diff).toContain("+**Which tools help keep content fresh for AI search?**");
    expect(r.invariants.initial?.passed).toBe(true);
    expect(r.invariants.final?.passed).toBe(true);
    expect(r.eval?.judgeModel).toBe("fake-strong");
    expect(r.models).toMatchObject({ draftModel: "fake-standard", judgeModel: "fake-strong", verifierModels: ["fake-standard"] });
    expect(r.cost.totalUsd).toBeCloseTo(0.046);
    expect(Object.keys(r.cost.byPurpose).sort()).toEqual(["draft_hunks", "judge", "verify_claims"]);
    expect(r.steps).toHaveLength(5);
    expect(JSON.parse(JSON.stringify(set))).toEqual(set);

    const out = `${process.env.TMPDIR ?? "/tmp"}/golden-${fx.site.id}.json`;
    await writeGoldenSet(out, set);
    const { readFile, rm } = await import("node:fs/promises");
    expect(JSON.parse(await readFile(out, "utf8")).runCount).toBe(1);
    await rm(out);
  });

  it("computes M1 metrics from the persisted rows", async () => {
    const m = await computeM1Metrics(db, { workspaceId: fx.workspaceId, runIds: [runId], aeoBatchId: fx.aeoBatchId });
    expect(m.runs).toMatchObject({ total: 1, withDraft: 1, withEval: 1, evalPassed: 1, autoApprovable: 1 });
    expect(m.hunks.total).toBe(3);
    expect(m.invariants.hunkLevel.initial.all).toEqual({ passed: 3, total: 3, rate: 1 });
    expect(m.invariants.runLevel.final.internal_links_preserved.rate).toBe(1);
    expect(m.claims.byStatus.verified).toBeGreaterThanOrEqual(2);
    expect(m.claims.byChangeType.add_aeo_answer?.verified).toBeGreaterThanOrEqual(2);
    for (const d of RUBRIC_DIMENSIONS) expect(m.rubric.perDimension[d].n).toBe(1);
    expect(m.rubric.overall.mean).toBeCloseTo((4 * 5 + 5) / 6);
    expect(m.judge.verdicts).toEqual({ accept: 3, revise: 0, reject: 0 });
    expect(m.cost.refreshRuns.totalUsd).toBeCloseTo(0.046);
    expect(m.cost.refreshRuns.byPurpose.judge?.calls).toBe(1);
    expect(m.cost.aeoBatch).toMatchObject({ probes: 6, okProbes: 6 });
    expect(m.latency.stepDurationMs.drafting?.n).toBe(1);
  });
});

describe("executeRefreshRun (failure paths)", () => {
  it("fails at prioritizing when the page is locked, without any LLM call", async () => {
    const runId = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.pricingPageId, trigger: "manual" });
    const llm = happyLlm();
    const res = await executeRefreshRun(db, llm, runId, { now: NOW, stepOptions: { baseDelayMs: 1 } });
    expect(res.state).toBe("failed");
    expect(res.error).toContain('step "prioritizing" failed after 1 attempt(s)');
    expect(res.error).toContain("page is locked");
    expect(res.error).toContain("/pricing is a locked path");
    expect(llm.calls).toHaveLength(0);
  });

  it("dead-letters drafting after retries when the provider keeps failing, keeping failed attempt rows + ledger", async () => {
    const runId = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "manual" });
    const llm = new FakeLlm(() => {
      throw new Error("simulated provider outage");
    }, ledger);
    const res = await executeRefreshRun(db, llm, runId, { now: NOW, stepOptions: { maxAttempts: 2, baseDelayMs: 1 } });
    expect(res.state).toBe("failed");
    expect(res.error).toContain('step "drafting" failed after 2 attempt(s)');
    expect(res.error).toContain("simulated provider outage");
    const steps = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt));
    expect(steps.filter((s) => s.step === "drafting").map((s) => [s.attempt, s.status])).toEqual([
      [1, "failed"],
      [2, "failed"],
    ]);
    const failedLedger = await db.select().from(llmCostLedger).where(eq(llmCostLedger.refreshRunId, runId));
    expect(failedLedger).toHaveLength(2);
    expect(failedLedger.every((r) => !r.success)).toBe(true);
    const run = await getRun(db, runId);
    expect(run.totalCostUsd).toBeCloseTo(0.024);
    expect(await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId))).toHaveLength(0);
  });

  it("demands a recrawl for a stale snapshot and fails without a recrawl function", async () => {
    const runId = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "manual" });
    const later = new Date(NOW.getTime() + 72 * 3_600_000);
    const res = await executeRefreshRun(db, happyLlm(), runId, { now: later, stepOptions: { baseDelayMs: 1 } });
    expect(res.state).toBe("failed");
    expect(res.error).toMatch(/snapshot is \d+\.\dh old \(max 24h\) and no recrawl function/);

    const runId2 = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "manual" });
    const recrawled: string[] = [];
    const recrawl = async (url: string) => {
      recrawled.push(url);
      await db.update(pages).set({ lastCrawledAt: later }).where(eq(pages.id, fx.contentDecayPageId));
    };
    // Stop after the crawl step by making drafting fail fast (we only care about the recrawl here).
    const llm = new FakeLlm(() => {
      throw new Error("stop");
    }, ledger);
    await executeRefreshRun(db, llm, runId2, { now: later, recrawl, stepOptions: { maxAttempts: 1, baseDelayMs: 1 } });
    expect(recrawled).toEqual([fx.site.urls.contentDecay]);
    const crawl = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId2));
    const out = crawl.find((s) => s.step === "crawling")!.output as { recrawled: boolean };
    expect(out.recrawled).toBe(true);
  });
});


describe("no-change assessments", () => {
  const reason = "The guide already explains the search metrics with current, sourced definitions.";
  const draft = { summary: "The guide is up to date.", noChangeReason: reason, targetQueries: [], hunks: [] };

  it("offers a manual recheck only when this article gains a usable live comparison", async () => {
    const site = await seedFixture(db);
    const { workspaceId, targetPageId: pageId } = site;
    const model = new FakeLlm(() => draft, ledger);
    const input = { workspaceId, pageId, trigger: "manual" as const };
    const settings = (patch: Partial<typeof workspaces.$inferInsert>) =>
      db.update(workspaces).set(patch).where(eq(workspaces.id, workspaceId));
    try {
      await settings({ gscMode: "live_oauth" });
      const id = await createRefreshRun(db, input);
      expect(await executeRefreshRun(db, model, id)).toMatchObject({ state: "no_changes" });
      const detail = () => getRunDetail(db, id);
      const before = await detail();
      expect(before.draft.inputs).toEqual({
        facts: 1, searchSource: null, comparison: "none", strikingQueries: 0, prompts: 0, answerSamples: 0,
      });
      expect(before.newSearchComparison).toBeNull();

      const batchId = crypto.randomUUID();
      const sync = new Date();
      await settings({ gscRefreshTokenEnc: "test", gscLastSyncAt: sync, gscBatchId: batchId });
      const weeks = weekStarts(new Date(sync.getTime() - GSC_DATA_LAG_DAYS * 86400000), 8);
      const rows = weeks.map(date => ({
        workspaceId, pageId, date, batchId, url: site.site.urls.target, query: "private example",
        clicks: 8, impressions: 100, ctr: 0.08, position: 5, source: "live_oauth" as const,
      }));
      await db.insert(gscMetrics).values(rows.slice(1));
      expect((await detail()).newSearchComparison).toBeNull();
      await db.insert(gscMetrics).values(rows[0]!);
      const after = await detail();
      const through = (start: string) => new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
      const next = new Date(Date.parse(weeks[7]!) + 7 * 86400000).toISOString().slice(0, 10);
      expect(after.newSearchComparison).toEqual({
        prior: { clicks: 32, impressions: 400, from: weeks[0], through: through(weeks[4]!) },
        recent: { clicks: 32, impressions: 400, from: weeks[4], through: through(next) },
      });
      const earlier = weekStarts(new Date(weeks[0]!), 4);
      await db.insert(gscMetrics).values(earlier.map(date => ({ ...rows[0]!, date, clicks: 12 })));
      expect((await detail()).newSearchComparison?.prior).toEqual({
        clicks: 40, impressions: 400, from: earlier[0], through: through(weeks[4]!),
      });
      expect(after.draft.inputs).toEqual(before.draft.inputs);
      expect((await getRunSteps(db, id)).draftInputs).toEqual(before.draft.inputs);
      expect(after.page.cooldown.inCooldown).toBe(true);
      expect((await pagePriority(db, workspaceId, pageId))?.breakdown.excluded).toBe(true);
      for (const patch of [
        { gscBatchId: crypto.randomUUID() }, { gscLastSyncAt: new Date(Date.now() - 9 * 86400000) },
        { gscRefreshTokenEnc: null }, { gscMode: "fixture_replay" as const }, { gscLastError: "Sync failed" },
      ]) {
        await settings(patch);
        expect((await detail()).newSearchComparison).toBeNull();
        await settings({ gscMode: "live_oauth", gscRefreshTokenEnc: "test", gscLastSyncAt: sync, gscBatchId: batchId, gscLastError: null });
      }
      expect(model.calls).toHaveLength(1);
      const newerId = await createRefreshRun(db, { ...input, cooldownOverride: true });
      expect((await detail()).newSearchComparison).toBeNull();
      expect((await detail()).page.activeRunId).toBe(newerId);
      await executeRefreshRun(db, model, newerId);
      expect((await detail()).page.activeRunId).toBeNull();
      await settings({ gscLastSyncAt: new Date() });
      const newer = await getRunDetail(db, newerId);
      expect(newer.draft.inputs).toMatchObject({ comparison: "available", searchSource: "live_oauth" });
      expect((await getRunSteps(db, newerId)).draftInputs).toEqual(newer.draft.inputs);
      expect(JSON.stringify(newer.draft.inputs)).not.toContain("private example");
      expect(newer.newSearchComparison).toBeNull();
      await db.update(runSteps).set({ output: { noChangeReason: reason } })
        .where(and(eq(runSteps.refreshRunId, newerId), eq(runSteps.step, "drafting")));
      expect(await getRunDetail(db, newerId)).toMatchObject({ draft: { inputs: null }, newSearchComparison: null });
      expect((await getRunSteps(db, newerId)).draftInputs).toBeNull();
    } finally {
      await cleanupFixture(db, workspaceId);
    }
  });

  it("requires an explicit reason and rejects edit targets on an unchanged page", () => {
    expect(DraftOutputSchema.safeParse(draft).success).toBe(true);
    expect(DraftOutputSchema.safeParse({ ...draft, noChangeReason: null }).success).toBe(false);
    expect(DraftOutputSchema.safeParse({ ...draft, noChangeReason: "   " }).success).toBe(false);
    expect(DraftOutputSchema.safeParse({ ...draft, targetQueries: ["new targets"] }).success).toBe(false);
    expect(DraftOutputSchema.safeParse({ ...cannedDraft(fx.site, fx.factId), noChangeReason: reason }).success).toBe(false);
  });

  it("keeps an offer finding accessible during a no-edit cooldown, scoped to the assessed page", async () => {
    const site = await seedFixture(db, { lastCrawledAt: new Date() });
    const { workspaceId, targetPageId: pageId } = site;
    const model = new FakeLlm(() => draft, ledger);
    try {
      await db.update(pages).set({ markdown: "Acme Pro comes with a 5-day free trial." }).where(eq(pages.id, site.pricingPageId));
      await db.update(pages).set({ markdown: "Acme offers a 14-day free trial on every plan." }).where(eq(pages.id, pageId));
      const other = await createRefreshRun(db, { workspaceId, pageId: site.contentDecayPageId, trigger: "manual" });
      expect(await executeRefreshRun(db, model, other)).toMatchObject({ state: "no_changes" });
      expect((await getRunDetail(db, other)).offerReview).toBeNull();
      const runId = await createRefreshRun(db, { workspaceId, pageId, trigger: "manual" });
      expect(await executeRefreshRun(db, model, runId)).toMatchObject({ state: "no_changes" });
      const detail = await getRunDetail(db, runId);
      expect(detail.page.cooldown.inCooldown).toBe(true);
      expect(detail.offerReview).toEqual({ decision: "unreviewed", offers: ["14 days"] });
      expect(model.calls.map((c) => c.purpose)).toEqual(["draft_hunks", "draft_hunks"]);
    } finally {
      await cleanupFixture(db, workspaceId);
    }
  });

  it("ends an all-identical proposal without paying for a verifier or judge", async () => {
    const isolated = await seedFixture(db, { lastCrawledAt: new Date() });
    const { workspaceId, targetPageId: pageId } = isolated;
    const repeated = cannedDraft(isolated.site, isolated.factId);
    repeated.hunks = repeated.hunks.map((h) => ({ ...h, proposedText: h.originalText }));
    const model = new FakeLlm(() => repeated, ledger);
    try {
      const runId = await createRefreshRun(db, { workspaceId, pageId, trigger: "manual" });
      expect(await executeRefreshRun(db, model, runId)).toEqual({ state: "no_changes", error: null });
      expect(model.calls.map((c) => c.purpose)).toEqual(["draft_hunks"]);
      const detail = await getRunDetail(db, runId);
      expect(detail.run.noChangeReason).toContain("repeated the original text");
      expect(detail.hunks).toEqual([]);
    } finally {
      await cleanupFixture(db, workspaceId);
    }
  });

  it("completes after drafting, keeps the reason and spend, and cools down only that snapshot", async () => {
    const isolated = await seedFixture(db, { lastCrawledAt: new Date() });
    const { workspaceId, targetPageId: pageId } = isolated;
    const input = { workspaceId, pageId, trigger: "manual" as const };
    const model = new FakeLlm(() => draft, ledger);
    try {
      const runId = await createRefreshRun(db, input);
      expect(await executeRefreshRun(db, model, runId)).toEqual({ state: "no_changes", error: null });
      expect(await executeRefreshRun(db, model, runId)).toEqual({ state: "no_changes", error: null });
      expect(model.calls.map((c) => c.purpose)).toEqual(["draft_hunks"]);
      const detail = await getRunDetail(db, runId);
      expect(detail.run).toMatchObject({ noChangeReason: reason, revisionHash: null, autoApprovable: null, totalCostUsd: 0.012 });
      expect(detail.page).toMatchObject({ cooldown: { inCooldown: true, lastPublishedAt: null, lastNoChangeAt: expect.any(String) } });
      expect(detail.run.completedAt).toBeTruthy();
      expect(detail.hunks).toEqual([]);
      expect(detail.eval).toBeNull();
      expect(await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId))).toEqual([]);
      const steps = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt));
      expect(steps.map((s) => s.step)).toEqual(["crawling", "prioritizing", "drafting"]);
      expect(steps[2]).toMatchObject({ status: "succeeded", output: { noChangeReason: reason, hunkCount: 0 } });
      expect((await getCooldowns(db, workspaceId)).items).toEqual([expect.objectContaining({ pageId, lastPublishedAt: null, inCooldown: true })]);
      expect((await pagePriority(db, workspaceId, pageId))?.breakdown.excluded).toBe(true);
      expect((await pagePriority(db, workspaceId, pageId, { overrideCooldown: true }))?.breakdown.excluded).toBe(false);

      const blocked = await createRefreshRun(db, input);
      expect(await executeRefreshRun(db, model, blocked)).toMatchObject({ state: "failed", error: expect.stringContaining("cooldown") });
      expect(model.calls).toHaveLength(1);
      const override = await createRefreshRun(db, { ...input, cooldownOverride: true });
      expect(await executeRefreshRun(db, model, override)).toEqual({ state: "no_changes", error: null });
      expect(model.calls).toHaveLength(2);

      const [active] = await db.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, workspaceId));
      await db.update(brandProfiles).set({ active: false }).where(eq(brandProfiles.id, active!.id));
      await db.insert(brandProfiles).values({
        workspaceId, active: true, version: active!.version + 1, profile: active!.profile, factsProfileId: active!.id,
        sourcePageUrls: active!.sourcePageUrls, extractionModel: active!.extractionModel,
      });
      expect((await getCooldowns(db, workspaceId)).items).toEqual([]);
      expect((await pagePriority(db, workspaceId, pageId))?.breakdown.excluded).toBe(false);
      const reassessed = await createRefreshRun(db, input);
      expect(await executeRefreshRun(db, model, reassessed)).toEqual({ state: "no_changes", error: null });
      expect((await getCooldowns(db, workspaceId)).items).toHaveLength(1);
      await db.update(pages).set({ contentHash: "updated-after-assessment" }).where(eq(pages.id, pageId));
      expect((await pagePriority(db, workspaceId, pageId))?.breakdown.excluded).toBe(false);
      expect((await getCooldowns(db, workspaceId)).items).toEqual([]);
    } finally {
      await cleanupFixture(db, workspaceId);
    }
  });
});
