/**
 * TEST-ONLY helpers for src/feedback + src/evals tests. Builds on the throwaway workspace from
 * refresh/test-fixtures.ts and drives REAL runs through the pipeline with MockProvider (no network, no spend), so the
 * hunks, claims and eval rows the feedback loop reads are the ones the pipeline actually persisted.
 */
import { asc, eq } from "drizzle-orm";
import { expect } from "vitest";
import { RUBRIC_DIMENSIONS, type ClaimVerifierOutput, type DraftOutput, type JudgeOutput } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { refreshHunks } from "../db/schema.js";
import { MockProvider } from "../llm/mock.js";
import { executeRefreshRun } from "../refresh/pipeline.js";
import { createRefreshRun } from "../refresh/state-machine.js";
import { SNIPPETS, type FixtureSite, type SeededFixture } from "../refresh/test-fixtures.js";

/** The unverified statistic hunk 0 adds (no Brand Fact, not on the page). */
export const CLAIM_SENTENCE = "Teams that refresh pages with Acme see 3x more AI citations within 30 days";
export const VISIBILITY_SENTENCE = "Over a few weeks these numbers show whether your refreshed pages are being picked up.";
export const CTA_ADDITION = "Start your free trial to see these numbers for your own site.";
export const TARGET_PATH = "/blogs/answer-engine-optimization-guide";

export function linkSentence(site: FixtureSite): string {
  return `If you are new to the topic, start with our [SEO fundamentals guide](${site.urls.seoFundamentals}).`;
}

/**
 * Five hunks on the fixture target page, one per gate condition:
 *  0 unverified statistic (ungrounded claim, judge revise/unverified_claim)
 *  1 clean date fix (judge accept)
 *  2 clean tightening the judge rejects (too_aggressive)
 *  3 adds a trial CTA to an unlocked section (judge revise/locked_cta_touched; passes invariants)
 *  4 drops an internal link (fails internal_links_preserved; judge accept)
 */
export function reviewDraft(site: FixtureSite): DraftOutput {
  return {
    summary: "Adds an AEO answer with a statistic, removes a stale year, tightens copy, adds a CTA and rewrites the intro link.",
    targetQueries: ["answer engine optimization guide"],
    hunks: [
      {
        sectionHeading: "What is answer engine optimization?",
        anchor: "what-is-answer-engine-optimization",
        changeType: "add_aeo_answer",
        originalText: SNIPPETS.aeoTechniques,
        proposedText: `${SNIPPETS.aeoTechniques} ${CLAIM_SENTENCE}.`,
        rationale: "Adds a citable statistic.",
        evidenceSignals: ["aeo:gap"],
        citedUrls: [],
        riskLevel: "high",
      },
      {
        sectionHeading: "",
        anchor: "__intro",
        changeType: "update_date_refs",
        originalText: SNIPPETS.intro2024,
        proposedText: "Many marketing teams still rely on manual content audits to keep pages current.",
        rationale: "Stale 2024 framing.",
        evidenceSignals: ["stale:2024"],
        citedUrls: [],
        riskLevel: "low",
      },
      {
        sectionHeading: "How Acme keeps content fresh",
        anchor: "how-acme-keeps-content-fresh",
        changeType: "tighten_structure",
        originalText: SNIPPETS.monitors,
        proposedText: "Acme monitors your existing pages and suggests a refresh as soon as rankings start to decay.",
        rationale: "Sharper sentence.",
        evidenceSignals: ["gsc:striking"],
        citedUrls: [],
        riskLevel: "low",
      },
      {
        sectionHeading: "Measuring AEO visibility",
        anchor: "measuring-aeo-visibility",
        changeType: "add_aeo_answer",
        originalText: VISIBILITY_SENTENCE,
        proposedText: `${VISIBILITY_SENTENCE} ${CTA_ADDITION}`,
        rationale: "Converts readers.",
        evidenceSignals: ["gsc:ctr"],
        citedUrls: [],
        riskLevel: "medium",
      },
      {
        sectionHeading: "",
        anchor: "__intro",
        changeType: "tighten_structure",
        originalText: linkSentence(site),
        proposedText: "New to the topic? Start with our SEO fundamentals guide.",
        rationale: "Shorter.",
        evidenceSignals: [],
        citedUrls: [],
        riskLevel: "low",
      },
    ],
  };
}

export function reviewClaims(site: FixtureSite): ClaimVerifierOutput {
  return {
    claims: [
      {
        hunkIndex: 0,
        claim: CLAIM_SENTENCE,
        claimType: "numeric",
        status: "ungrounded",
        factId: null,
        sourceUrl: null,
        evidenceSnippet: null,
        reasoning: "No Brand Fact or cited page supports a 3x / 30-day figure.",
      },
      {
        hunkIndex: 2,
        claim: "Acme monitors existing pages and suggests refreshes",
        claimType: "capability",
        status: "verified",
        factId: null,
        sourceUrl: site.urls.target,
        evidenceSnippet: SNIPPETS.monitors,
        reasoning: "Stated on the page itself.",
      },
    ],
  };
}

export const JUDGE_NOTES = {
  claim: "The 3x citation statistic has no source.",
  tighten: "Rewrites a sentence that was already fine.",
  cta: "Adds a free-trial CTA to an editorial section.",
} as const;

export function reviewJudge(): JudgeOutput {
  return {
    scores: RUBRIC_DIMENSIONS.map((dimension) => ({ dimension, score: 4, justification: `fixture ${dimension}` })),
    hunkVerdicts: [
      { hunkIndex: 0, verdict: "revise", reasonCode: "unverified_claim", note: JUDGE_NOTES.claim },
      { hunkIndex: 1, verdict: "accept", reasonCode: null, note: "ok" },
      { hunkIndex: 2, verdict: "reject", reasonCode: "too_aggressive", note: JUDGE_NOTES.tighten },
      { hunkIndex: 3, verdict: "revise", reasonCode: "locked_cta_touched", note: JUDGE_NOTES.cta },
      { hunkIndex: 4, verdict: "accept", reasonCode: null, note: "ok" },
    ],
    failureModes: ["unsupported_statistic"],
    critique: "fixture critique",
  };
}

export function mockLlm(responses: { draft: DraftOutput; claims: ClaimVerifierOutput; judge: JudgeOutput }): MockProvider {
  return new MockProvider({
    responses: {
      DraftOutput: responses.draft,
      RepairOutput: { repairs: [] },
      ClaimVerifierOutput: responses.claims,
      JudgeOutput: responses.judge,
    },
  });
}

/** Creates a run on `pageId` and drives it through the real pipeline to awaiting_approval. Returns the run id. */
export async function runToApproval(
  db: Db,
  fx: SeededFixture,
  opts: {
    pageId?: string;
    trigger?: "manual" | "m1_eval";
    draft?: DraftOutput;
    claims?: ClaimVerifierOutput;
    judge?: JudgeOutput;
  } = {},
): Promise<string> {
  const runId = await createRefreshRun(db, {
    workspaceId: fx.workspaceId,
    pageId: opts.pageId ?? fx.targetPageId,
    trigger: opts.trigger ?? "manual",
    priorityScore: fx.priority.total,
    priorityBreakdown: fx.priority,
  });
  const llm = mockLlm({
    draft: opts.draft ?? reviewDraft(fx.site),
    claims: opts.claims ?? reviewClaims(fx.site),
    judge: opts.judge ?? reviewJudge(),
  });
  const res = await executeRefreshRun(db, llm, runId, { now: new Date(), stepOptions: { baseDelayMs: 1, maxAttempts: 1 } });
  expect(res).toEqual({ state: "awaiting_approval", error: null });
  return runId;
}

export async function hunkIds(db: Db, runId: string): Promise<string[]> {
  const rows = await db
    .select({ id: refreshHunks.id })
    .from(refreshHunks)
    .where(eq(refreshHunks.refreshRunId, runId))
    .orderBy(asc(refreshHunks.ordinal));
  return rows.map((r) => r.id);
}
