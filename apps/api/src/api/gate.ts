/**
 * Approval gate as the API shows it. Eligibility itself is NOT computed here: it comes from implementer D's shared
 * `runApprovalEligibility` (src/feedback/eligibility.ts) — the same function `bulkApprove` uses — so the inbox badge
 * and the bulk action can never disagree. This module only adds non-blocking reviewer warnings and serialization.
 *
 * Policy (Observer decision 2 + lead follow-up): a hunk is clean-approvable only with 0 judge `reject` verdicts,
 * 0 `ungrounded` claims, all 6 invariants passing in a LIVE re-check of the set that would ship (current brand
 * profile guardrails included), and a judge verdict that exists (missing = not clean).
 */
import type { ClaimStatus } from "@maintouch/shared";
import type { DbExecutor } from "../refresh/state-machine.js";
import { runApprovalEligibility, type HunkEligibility } from "../feedback/review.js";

export type JudgeVerdict = "accept" | "revise" | "reject";

export const GATE_POLICY =
  "per hunk: all 6 invariants pass (live re-check with the current brand profile), 0 ungrounded claims, " +
  "a judge verdict exists and is not reject";

export interface ApprovalEligibility extends HunkEligibility {
  /** Non-blocking signals a reviewer should look at (never affect `eligible`). */
  warnings: string[];
}

export function reviewWarnings(claimStatuses: readonly ClaimStatus[], verdict: JudgeVerdict | null): string[] {
  const warnings: string[] = [];
  if (verdict === "revise") warnings.push("judge_revise");
  const needsReview = claimStatuses.filter((s) => s === "needs_review").length;
  if (needsReview > 0) warnings.push(`needs_review_claims:${needsReview}`);
  return warnings;
}

/**
 * The shared eligibility map for a run, failing CLOSED: if the live re-check cannot run (e.g. the run's brand
 * profile is gone), every hunk is reported ineligible with the reason instead of failing the whole read.
 */
export async function liveEligibility(
  db: DbExecutor,
  runId: string,
  hunkIds: readonly string[],
): Promise<{ byHunkId: Map<string, HunkEligibility>; error: string | null }> {
  if (hunkIds.length === 0) return { byHunkId: new Map(), error: null };
  try {
    return { byHunkId: await runApprovalEligibility(db, runId), error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `eligibility unavailable: ${message}`;
    return { byHunkId: new Map(hunkIds.map((id) => [id, { eligible: false, reasons: [reason] }])), error: message };
  }
}
