/**
 * Every rejection (hunk or whole run) writes, in the caller's transaction:
 *   1. a proposed Brand Profile rule (proposed_rules, status pending), and
 *   2. a regression eval case (eval_cases kind "regression", source "rejection") that replays the rejected hunk,
 * linked both ways (rule.evalCaseId ↔ expectation.ruleId), and emits `rule.proposed` on commit.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ChangeTypeSchema,
  ClaimVerificationSchema,
  InvariantIdSchema,
  RejectionReasonSchema,
  RiskLevelSchema,
  type CannibalizationConflict,
  type ClaimVerification,
  type RefreshHunk,
  type RejectionReason,
} from "@maintouch/shared";
import { evalCases, proposedRules } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { HunkRow } from "./context.js";
import { deterministicCheckFor, proposeRule, type ProposedRuleRow } from "./rules.js";

export type EvalCaseRow = typeof evalCases.$inferSelect;

export const RegressionCaseInputSchema = z.object({
  /** "hunk" = a single hunk was rejected; "run" = the whole draft was rejected (this is its most representative hunk). */
  scope: z.enum(["hunk", "run"]),
  runId: z.string(),
  hunkId: z.string(),
  pageUrl: z.string(),
  pagePath: z.string(),
  anchor: z.string(),
  sectionHeading: z.string(),
  changeType: ChangeTypeSchema,
  originalText: z.string(),
  proposedText: z.string(),
  rationale: z.string(),
  citedUrls: z.array(z.string()),
  riskLevel: RiskLevelSchema,
  /** Finalized claims of the rejected hunk (hunkIndex 0 = the replayed hunk). */
  claims: z.array(ClaimVerificationSchema),
  note: z.string().nullable(),
});
export type RegressionCaseInput = z.infer<typeof RegressionCaseInputSchema>;

export const RegressionExpectationSchema = z.object({
  verdict: z.literal("reject"),
  reasonCode: RejectionReasonSchema,
  ruleId: z.string(),
  /** Invariant that enforces the rule once accepted (null = only the judge/drafter can catch a repeat). */
  deterministicCheck: InvariantIdSchema.nullable(),
  forbiddenSubstrings: z.array(z.string()),
});
export type RegressionExpectation = z.infer<typeof RegressionExpectationSchema>;

/** The rejected hunk as a standalone RefreshHunk (for replays). */
export function hunkFromCase(input: RegressionCaseInput): RefreshHunk {
  return {
    sectionHeading: input.sectionHeading,
    anchor: input.anchor,
    changeType: input.changeType,
    originalText: input.originalText,
    proposedText: input.proposedText,
    rationale: input.rationale || "regression replay",
    evidenceSignals: [],
    citedUrls: input.citedUrls,
    riskLevel: input.riskLevel,
  };
}

export interface RecordRejectionInput {
  workspaceId: string;
  runId: string;
  page: { id: string; path: string; url: string; h1: string };
  hunkRow: HunkRow;
  /** Claims of this hunk (any hunkIndex; re-indexed to 0 in the case). */
  claims: ClaimVerification[];
  reasonCode: RejectionReason;
  note: string | null;
  judgeNote: string | null;
  cannibalization: CannibalizationConflict[];
  scope: "hunk" | "run";
}

export async function recordRejection(
  tx: DbExecutor,
  input: RecordRejectionInput,
): Promise<{ rule: ProposedRuleRow; evalCase: EvalCaseRow }> {
  const { hunkRow, page } = input;
  // The AI's draft is what was rejected, not a reviewer edit.
  const hunk: RefreshHunk = {
    sectionHeading: hunkRow.sectionHeading,
    anchor: hunkRow.anchor,
    changeType: hunkRow.changeType,
    originalText: hunkRow.originalText,
    proposedText: hunkRow.proposedText,
    rationale: hunkRow.rationale,
    evidenceSignals: hunkRow.evidenceSignals,
    citedUrls: hunkRow.citedUrls,
    riskLevel: hunkRow.riskLevel,
  };
  const proposal = proposeRule({
    reasonCode: input.reasonCode,
    note: input.note,
    page: { path: page.path, url: page.url, h1: page.h1 },
    hunk,
    claims: input.claims,
    judgeNote: input.judgeNote,
    cannibalization: input.cannibalization,
  });

  const ruleId = randomUUID();
  const caseId = randomUUID();
  const caseInput: RegressionCaseInput = {
    scope: input.scope,
    runId: input.runId,
    hunkId: hunkRow.id,
    pageUrl: page.url,
    pagePath: page.path,
    anchor: hunk.anchor,
    sectionHeading: hunk.sectionHeading,
    changeType: hunk.changeType,
    originalText: hunk.originalText,
    proposedText: hunk.proposedText,
    rationale: hunk.rationale,
    citedUrls: hunk.citedUrls,
    riskLevel: hunk.riskLevel,
    claims: input.claims.map((c) => ({ ...c, hunkIndex: 0 })),
    note: input.note,
  };
  const expectation: RegressionExpectation = {
    verdict: "reject",
    reasonCode: input.reasonCode,
    ruleId,
    deterministicCheck: deterministicCheckFor(proposal.rulePayload),
    forbiddenSubstrings: proposal.forbiddenSubstrings,
  };

  const [evalCase] = await tx
    .insert(evalCases)
    .values({
      id: caseId,
      workspaceId: input.workspaceId,
      pageId: page.id,
      refreshRunId: input.runId,
      hunkId: hunkRow.id,
      kind: "regression",
      source: "rejection",
      name: `${input.reasonCode} · ${page.path}#${hunk.anchor}`,
      input: caseInput,
      expectation,
    })
    .returning();
  const [rule] = await tx
    .insert(proposedRules)
    .values({
      id: ruleId,
      workspaceId: input.workspaceId,
      sourceHunkId: hunkRow.id,
      sourceRunId: input.runId,
      reasonCode: input.reasonCode,
      ruleType: proposal.ruleType,
      ruleText: proposal.ruleText,
      rulePayload: proposal.rulePayload,
      reviewerNote: input.note,
      status: "pending",
      evalCaseId: caseId,
    })
    .returning();
  if (!evalCase || !rule) throw new Error("insert of proposed rule / regression eval case returned no row");
  await emitEvent(tx, { type: "rule.proposed", workspaceId: input.workspaceId, ruleId, reasonCode: input.reasonCode, hunkId: hunkRow.id });
  return { rule, evalCase };
}
