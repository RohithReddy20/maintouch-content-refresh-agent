/**
 * TEST-ONLY: seeds a throwaway workspace (refresh/test-fixtures `seedFixture`) plus everything the read-only API
 * renders — an awaiting_approval run with hunks / claims / judge verdicts / steps / ledger rows, a published run with
 * a publication + page versions (drives cooldowns), proposed rules, eval cases and an eval suite run. Rows are inserted
 * directly (no pipeline, no LLM). Delete with `cleanupApiFixture`. Never imported by production code.
 */
import { eq } from "drizzle-orm";
import type { InvariantReport, JudgeOutput } from "@maintouch/shared";
import { createApp } from "../server.js";
import type { AppDeps } from "../api/deps.js";
import type { Db } from "../db/client.js";
import {
  aeoProbeRuns,
  claimVerifications,
  cmsPublications,
  evalCases,
  evalRuns,
  evalSuiteRuns,
  llmCostLedger,
  pages,
  pageVersions,
  proposedRules,
  refreshHunks,
  refreshRuns,
  runSteps,
} from "../db/schema.js";
import {
  cannedClaims,
  cannedDraft,
  cannedJudge,
  cleanupFixture,
  seedFixture,
  STRIKING_QUERY,
  type SeededFixture,
} from "../refresh/test-fixtures.js";

export const DAY_MS = 86_400_000;

export interface SeededApiFixture extends SeededFixture {
  /** awaiting_approval run on the target page: hunk 0 eligible, hunk 1 judge-rejected, hunk 2 ungrounded + invariant fail. */
  runId: string;
  hunkIds: string[];
  evalRunId: string;
  /** published run on the content-decay page (published 3 days ago → in cooldown). */
  publishedRunId: string;
  publicationId: string;
  pendingRuleId: string;
  acceptedRuleId: string;
  regressionCaseId: string;
  suiteRunId: string;
}

export const noopLog = (): void => undefined;

export function testApp(db: Db, extra: Partial<AppDeps> = {}) {
  return createApp({ db, engine: null, log: noopLog, ...extra });
}

function invariantReport(hunkPassed: boolean[]): InvariantReport {
  return {
    passed: hunkPassed.every(Boolean),
    checks: [
      { id: "banned_claims", passed: hunkPassed.every(Boolean), details: "fixture", offendingHunks: hunkPassed.flatMap((p, i) => (p ? [] : [i])) },
    ],
    diffRatio: 0.05,
    hunkPassed,
  };
}

export async function seedApiFixture(db: Db): Promise<SeededApiFixture> {
  const fx = await seedFixture(db);
  const [target] = await db.select({ contentHash: pages.contentHash }).from(pages).where(eq(pages.id, fx.targetPageId));
  const now = Date.now();

  const [run] = await db
    .insert(refreshRuns)
    .values({
      workspaceId: fx.workspaceId,
      pageId: fx.targetPageId,
      state: "awaiting_approval",
      trigger: "manual",
      brandProfileId: fx.profileId,
      priorityScore: fx.priority.total,
      priorityBreakdown: fx.priority,
      baseContentHash: target!.contentHash,
      revisionHash: "rev-fixture",
      llmProvider: "mock",
      draftModel: "fixture",
      autoApprovable: false,
      totalCostUsd: 0.046,
      startedAt: new Date(now - 60_000),
    })
    .returning({ id: refreshRuns.id });
  const runId = run!.id;

  const draft = cannedDraft(fx.site, fx.factId);
  const hunkRows = await db
    .insert(refreshHunks)
    .values(
      draft.hunks.map((h, i) => ({
        refreshRunId: runId,
        pageId: fx.targetPageId,
        ordinal: i,
        ...h,
        invariantsPassed: i !== 2,
        invariantViolations: i === 2 ? ["banned_claims"] : [],
        cannibalization: [],
      })),
    )
    .returning({ id: refreshHunks.id, ordinal: refreshHunks.ordinal });
  const hunkIds = [...hunkRows].sort((a, b) => a.ordinal - b.ordinal).map((h) => h.id);

  const claims = cannedClaims(fx.site, fx.factId).claims;
  await db.insert(claimVerifications).values([
    ...claims.map((c, i) => ({
      refreshRunId: runId,
      hunkId: hunkIds[0]!,
      claim: c.claim,
      claimType: c.claimType,
      status: c.status,
      factId: i === 0 ? fx.factId : null,
      sourceUrl: c.sourceUrl,
      evidenceSnippet: c.evidenceSnippet,
      evidenceVerbatim: true,
      downgradedFrom: null,
      origin: "llm" as const,
      reasoning: c.reasoning,
      verifierModel: "fixture",
    })),
    {
      refreshRunId: runId,
      hunkId: hunkIds[2]!,
      claim: "Acme refreshes pages within 24 hours",
      claimType: "numeric" as const,
      status: "ungrounded" as const,
      factId: null,
      sourceUrl: null,
      evidenceSnippet: null,
      evidenceVerbatim: false,
      downgradedFrom: "verified" as const,
      origin: "deterministic" as const,
      reasoning: "No fact supports the 24-hour figure.",
      verifierModel: "fixture",
    },
  ]);

  const judge: JudgeOutput = cannedJudge(3);
  judge.hunkVerdicts[1] = { hunkIndex: 1, verdict: "reject", reasonCode: "too_aggressive", note: "drops the year" };
  judge.hunkVerdicts[2] = { hunkIndex: 2, verdict: "revise", reasonCode: "unverified_claim", note: "ungrounded figure" };
  const [ev] = await db
    .insert(evalRuns)
    .values({
      workspaceId: fx.workspaceId,
      refreshRunId: runId,
      judgeModel: "fixture-judge",
      rubricVersion: "judge-rubric@test",
      judge,
      overallScore: 4.17,
      deterministicPassed: false,
      invariantReport: invariantReport([true, true, false]),
      claimSummary: { verified: 2, needs_review: 0, ungrounded: 1 },
      passed: false,
      gateReasons: ["1 ungrounded claim", "judge rejected hunk 1"],
      costUsd: 0.03,
    })
    .returning({ id: evalRuns.id });

  const steps = ["queued", "crawling", "prioritizing", "drafting", "verifying_claims", "evaluating"] as const;
  const [draftingStep] = await db
    .insert(runSteps)
    .values(
      steps.map((step, i) => ({
        refreshRunId: runId,
        step,
        status: "succeeded" as const,
        attempt: 1,
        input: { fixture: true },
        output:
          step === "drafting"
            ? {
                promptVersion: "refresh-prompts@test",
                summary: draft.summary,
                targetQueries: draft.targetQueries,
                diffStats: { ratio: 0.05 },
                initialInvariantReport: invariantReport([true, true, false]),
                finalInvariantReport: invariantReport([true, true, false]),
                cannibalization: {
                  hunksWithConflicts: 0,
                  conflicts: [],
                  targetQueryConflicts: [
                    {
                      candidate: STRIKING_QUERY,
                      competingUrl: fx.site.urls.aeoChecklist,
                      matchedField: "title",
                      matchedText: "Answer Engine Optimization Checklist",
                      similarity: 0.61,
                      tokenOverlap: 0.5,
                      severity: "block",
                    },
                  ],
                },
                linkAudit: [{ hunkIndex: 0, href: fx.site.urls.platform, internal: true, crawled: true }],
              }
            : { ok: true },
        costUsd: step === "drafting" ? 0.012 : 0,
        startedAt: new Date(now - 60_000 + i * 1000),
        finishedAt: new Date(now - 60_000 + i * 1000 + 500),
        durationMs: 500,
      })),
    )
    .returning({ id: runSteps.id, step: runSteps.step })
    .then((rows) => rows.filter((r) => r.step === "drafting"));

  const [probe] = await db
    .select({ id: aeoProbeRuns.id })
    .from(aeoProbeRuns)
    .where(eq(aeoProbeRuns.batchId, fx.aeoBatchId))
    .limit(1);
  const ledger = (purpose: string, costUsd: number, extra: Partial<typeof llmCostLedger.$inferInsert> = {}) => ({
    workspaceId: fx.workspaceId,
    purpose,
    provider: "mock",
    engine: "mock",
    model: `fixture-${purpose}`,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 800,
    cacheWriteTokens: 50,
    costUsd,
    costIsEstimate: purpose === "aeo_probe",
    latencyMs: 1500,
    success: true,
    ...extra,
  });
  await db.insert(llmCostLedger).values([
    ledger("draft_hunks", 0.012, { refreshRunId: runId, runStepId: draftingStep?.id ?? null }),
    ledger("verify_claims", 0.004, { refreshRunId: runId }),
    ledger("judge", 0.03, { refreshRunId: runId }),
    ledger("aeo_probe", 0.001, { aeoProbeRunId: probe!.id }),
    ledger("brand_fact_extract", 0.02, { success: false, error: "fixture failure" }),
  ]);

  // Published run on the content-decay page: publication + pre_publish/publish versions, published 3 days ago.
  const publishedAt = new Date(now - 3 * DAY_MS);
  const [pubRun] = await db
    .insert(refreshRuns)
    .values({
      workspaceId: fx.workspaceId,
      pageId: fx.contentDecayPageId,
      state: "published",
      trigger: "manual",
      cooldownOverride: true,
      publishAdapter: "github_pr",
      revisionHash: "rev-published",
      completedAt: publishedAt,
    })
    .returning({ id: refreshRuns.id });
  const [publication] = await db
    .insert(cmsPublications)
    .values({
      refreshRunId: pubRun!.id,
      pageId: fx.contentDecayPageId,
      adapterType: "github_pr",
      idempotencyKey: `${pubRun!.id}:rev-published:github_pr`,
      revisionHash: "rev-published",
      status: "published",
      externalRef: "abc123",
      diff: "--- a\n+++ b\n",
      payload: { fixture: true },
      publishedAt,
    })
    .returning({ id: cmsPublications.id });
  await db.insert(pageVersions).values([
    { pageId: fx.contentDecayPageId, version: 1, markdown: "# v1", contentHash: "h1", source: "crawl" },
    { pageId: fx.contentDecayPageId, version: 2, markdown: "# v1", contentHash: "h1", source: "pre_publish", refreshRunId: pubRun!.id, cmsPublicationId: publication!.id },
    { pageId: fx.contentDecayPageId, version: 3, markdown: "# v2", contentHash: "h2", source: "publish", refreshRunId: pubRun!.id, cmsPublicationId: publication!.id },
  ]);
  await db.update(pages).set({ lastPublishedAt: publishedAt }).where(eq(pages.id, fx.contentDecayPageId));

  const [regression] = await db
    .insert(evalCases)
    .values([
      {
        workspaceId: fx.workspaceId,
        pageId: fx.targetPageId,
        refreshRunId: runId,
        hunkId: hunkIds[1]!,
        kind: "regression" as const,
        source: "rejection" as const,
        name: "too_aggressive · /blogs/answer-engine-optimization-guide#__intro",
        input: { runId, hunkId: hunkIds[1] },
        expectation: { verdict: "reject", reasonCode: "too_aggressive" },
      },
    ])
    .returning({ id: evalCases.id });
  await db.insert(evalCases).values({
    workspaceId: fx.workspaceId,
    pageId: fx.targetPageId,
    refreshRunId: runId,
    kind: "golden",
    source: "m1_golden",
    name: "golden:/blogs/answer-engine-optimization-guide",
    input: { pageUrl: fx.site.urls.target },
    expectation: { invariantsMustPass: true },
  });

  const [pending] = await db
    .insert(proposedRules)
    .values({
      workspaceId: fx.workspaceId,
      sourceHunkId: hunkIds[1]!,
      sourceRunId: runId,
      reasonCode: "too_aggressive",
      ruleType: "voice_guideline",
      ruleText: "Keep the original year when removing freshness claims.",
      rulePayload: { op: "add_voice_guideline", text: "Keep the original year when removing freshness claims." },
      evalCaseId: regression!.id,
    })
    .returning({ id: proposedRules.id });
  const [accepted] = await db
    .insert(proposedRules)
    .values({
      workspaceId: fx.workspaceId,
      reasonCode: "unverified_claim",
      ruleType: "banned_claim",
      ruleText: "Ban: guaranteed #1 ranking",
      rulePayload: { op: "add_banned_claim", pattern: "guaranteed #1 ranking" },
      status: "accepted",
      appliedProfileId: fx.profileId,
      decidedAt: new Date(now - DAY_MS),
    })
    .returning({ id: proposedRules.id });

  const [suite] = await db
    .insert(evalSuiteRuns)
    .values({
      workspaceId: fx.workspaceId,
      trigger: "test",
      suites: ["invariants", "negative_controls"],
      passed: true,
      summary: { controls: { attempts: 13, detected: 13 } },
      results: { controls: [{ control: "dropped_link", detected: true }] },
      costUsd: 0,
      durationMs: 42,
    })
    .returning({ id: evalSuiteRuns.id });

  return {
    ...fx,
    runId,
    hunkIds,
    evalRunId: ev!.id,
    publishedRunId: pubRun!.id,
    publicationId: publication!.id,
    pendingRuleId: pending!.id,
    acceptedRuleId: accepted!.id,
    regressionCaseId: regression!.id,
    suiteRunId: suite!.id,
  };
}

export async function cleanupApiFixture(db: Db, fx: SeededApiFixture | undefined): Promise<void> {
  await cleanupFixture(db, fx?.workspaceId);
}

/** Read a JSON response, asserting status. */
export async function json<T = Record<string, unknown>>(res: Response, status = 200): Promise<T> {
  const body = (await res.json()) as T;
  if (res.status !== status) {
    throw new Error(`expected HTTP ${status}, got ${res.status}: ${JSON.stringify(body).slice(0, 500)}`);
  }
  return body;
}
