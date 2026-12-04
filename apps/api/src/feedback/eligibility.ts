/**
 * Single source of truth for "is this hunk clean-approvable?" — used by bulkApprove AND by the Approval Inbox badge
 * (run detail), so the two can never disagree.
 *
 * Gate policy (Observer decision 2 + Lead follow-up): a hunk is clean-approvable only with POSITIVE evidence —
 *   - every invariant passes for it in a LIVE re-check of the set that would ship (rejected hunks dropped, edits
 *     applied) against the run's pinned profile PLUS the current active profile's guardrails;
 *   - 0 ungrounded claims;
 *   - a judge verdict exists for it and is not "reject" (a missing verdict is not clean).
 * Eligibility is about content only; bulkApprove additionally requires reviewStatus "pending". `override` (bulkApprove)
 * can still approve an ineligible hunk.
 */
import { eq } from "drizzle-orm";
import { checkInvariants, type ClaimVerification } from "@maintouch/shared";
import { refreshRuns } from "../db/schema.js";
import { invariantContextFor } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { effectiveHunk, loadReviewContext, type HunkVerdict, type ReviewContext } from "./context.js";
import { ReviewError } from "./errors.js";

export const NO_JUDGE_VERDICT_REASON = "no judge verdict for this hunk";
export const REJECTED_HUNK_REASON = "hunk is rejected (not in the set that would ship)";

export interface HunkGateEvidence {
  /** Invariant ids this hunk fails in the live re-check of the shipping set. */
  invariantFailures: readonly string[];
  /** Stored claim verifications for this hunk. */
  claims: readonly ClaimVerification[];
  /** The latest judge's verdict for this hunk; null/undefined = the judge output has no verdict for it. */
  verdict: HunkVerdict | null | undefined;
}

export interface HunkEligibility {
  eligible: boolean;
  /** Why it is not clean-approvable (empty iff eligible), in a stable order: invariants, claims, judge. */
  reasons: string[];
}

/** Pure per-hunk core of the gate. */
export function hunkEligibility(evidence: HunkGateEvidence): HunkEligibility {
  const reasons: string[] = [];
  if (evidence.invariantFailures.length) reasons.push(`invariants failed: ${evidence.invariantFailures.join(", ")}`);
  const ungrounded = evidence.claims.filter((c) => c.status === "ungrounded");
  if (ungrounded.length) {
    reasons.push(`${ungrounded.length} ungrounded claim(s): ${ungrounded.map((c) => JSON.stringify(c.claim.slice(0, 120))).join("; ")}`);
  }
  const v = evidence.verdict;
  if (!v) {
    reasons.push(NO_JUDGE_VERDICT_REASON);
  } else if (v.verdict === "reject") {
    reasons.push(`judge verdict "reject"${v.reasonCode ? ` (${v.reasonCode})` : ""}${v.note ? `: ${v.note.slice(0, 200)}` : ""}`);
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Eligibility of every hunk of the run (Map in ordinal order), from an already-loaded review context. Runs the live
 * invariant re-check once for the shipping set. Rejected hunks are not in that set: they map to
 * { eligible: false, reasons: [REJECTED_HUNK_REASON] }.
 */
export function approvalEligibility(rc: ReviewContext): Map<string, HunkEligibility> {
  const shipping = rc.hunkRows.filter((h) => h.reviewStatus !== "rejected");
  const report = checkInvariants(invariantContextFor(rc.ctx, shipping.map(effectiveHunk)));
  const failuresById = new Map<string, string[]>();
  shipping.forEach((h, i) => {
    failuresById.set(
      h.id,
      report.checks.filter((c) => !c.passed && c.offendingHunks.includes(i)).map((c) => c.id),
    );
  });
  const out = new Map<string, HunkEligibility>();
  for (const row of rc.hunkRows) {
    if (row.reviewStatus === "rejected") {
      out.set(row.id, { eligible: false, reasons: [REJECTED_HUNK_REASON] });
      continue;
    }
    out.set(
      row.id,
      hunkEligibility({
        invariantFailures: failuresById.get(row.id) ?? [],
        claims: rc.claimsByHunkId.get(row.id) ?? [],
        verdict: rc.verdictByHunkId.get(row.id),
      }),
    );
  }
  return out;
}

/**
 * Per-hunk clean-approvability for a run (keyed by hunk id, every hunk of the run, ordinal order). Read-only; works in
 * any run state (the badge is meaningful while awaiting_approval). Errors: ReviewError 404 unknown run.
 */
export async function runApprovalEligibility(db: DbExecutor, runId: string): Promise<Map<string, HunkEligibility>> {
  const [run] = await db.select({ id: refreshRuns.id }).from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new ReviewError(404, `refresh run ${runId} not found`);
  return approvalEligibility(await loadReviewContext(db, runId));
}
