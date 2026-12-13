/**
 * Single source of truth for "is this hunk clean-approvable?" — used by bulkApprove AND by the Approval Inbox badge
 * (run detail), so the two can never disagree.
 *
 * Check current invariants, verified claims and an explicit acceptance. Human edits require individual sign-off.
 */
import { eq } from "drizzle-orm";
import { checkInvariants, type ClaimVerification } from "@maintouch/shared";
import { refreshRuns } from "../db/schema.js";
import { invariantContextFor } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { RETIRED_MESSAGE } from "./facts.js";
import { effectiveHunk, loadReviewContext, type HunkVerdict, type ReviewContext } from "./context.js";
import { ReviewError } from "./errors.js";

export const SNAPSHOT_FAILED = "The latest page scan failed. Scan the page again before approving or publishing.";
export function failedPage(page: ReviewContext["ctx"]["page"]) {
  return !!page.latestFetchFailure || page.httpStatus >= 400;
}

export const STALE_MESSAGE = "The saved page has changed or the draft has no original snapshot. Review a fresh draft before approving.";

export function hasStaleSnapshot({ run, page }: ReviewContext["ctx"]) {
  return run.state === "awaiting_approval" && (!run.baseContentHash || run.baseContentHash !== page.contentHash);
}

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
  retiredFact?: boolean;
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
  const unresolved = evidence.claims.filter((c) => c.status === "needs_review");
  if (unresolved.length) reasons.push(`${unresolved.length} claim(s) need review`);
  const v = evidence.verdict;
  if (!v) {
    reasons.push(NO_JUDGE_VERDICT_REASON);
  } else if (v.verdict !== "accept") {
    reasons.push(`judge verdict "${v.verdict}"${v.reasonCode ? ` (${v.reasonCode})` : ""}${v.note ? `: ${v.note.slice(0, 200)}` : ""}`);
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
  const stale = hasStaleSnapshot(rc.ctx);
  for (const row of rc.hunkRows) {
    if (failedPage(rc.ctx.page) && row.reviewStatus !== "rejected") {
      out.set(row.id, { eligible: false, reasons: [SNAPSHOT_FAILED] });
      continue;
    }
    if (stale && row.reviewStatus !== "rejected") {
      out.set(row.id, { eligible: false, reasons: [STALE_MESSAGE] });
      continue;
    }
    if (rc.retiredHunks.has(row.id)) {
      out.set(row.id, { eligible: false, retiredFact: true, reasons: [RETIRED_MESSAGE] });
      continue;
    }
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
