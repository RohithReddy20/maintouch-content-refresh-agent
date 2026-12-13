/**
 * Approval gate as the API shows it. Eligibility itself is NOT computed here: it comes from implementer D's shared
 * `approvalEligibility` (src/feedback/eligibility.ts) — the same function `bulkApprove` uses — so the inbox badge
 * and the bulk action agree. Explanatory warnings identify which edits need individual review.
 */
import type { ClaimStatus, ClaimVerification } from "@maintouch/shared";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { ExceptionState } from "../feedback/exceptions.js";
import { loadReviewContext } from "../feedback/context.js";
import { approvalEligibility, type HunkEligibility } from "../feedback/eligibility.js";

export type JudgeVerdict = "accept" | "revise" | "reject";

export const GATE_POLICY =
  "Bulk approval requires passing live checks, no unresolved claims and an explicit judge acceptance.";

export interface ApprovalEligibility extends HunkEligibility {
  /** Structured explanations for the reviewer. */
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
): Promise<{
  byHunkId: Map<string, HunkEligibility>;
  checkedClaims?: Map<string, ClaimVerification[]>;
  exceptions?: Map<string, ExceptionState>;
  /** Lookup only. Never serialize the full crawl into a run response. */
  savedPage?: (url: string) => string | undefined;
  error: string | null;
}> {
  if (hunkIds.length === 0) return { byHunkId: new Map(), error: null };
  try {
    const rc = await loadReviewContext(db, runId);
    return {
      byHunkId: approvalEligibility(rc), checkedClaims: rc.claimsByHunkId, exceptions: rc.exceptions, error: null,
      savedPage: url => Object.hasOwn(rc.ctx.pageTextByUrl, url) ? rc.ctx.pageTextByUrl[url] : undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `eligibility unavailable: ${message}`;
    return { byHunkId: new Map(hunkIds.map((id) => [id, { eligible: false, reasons: [reason] }])), error: message };
  }
}
