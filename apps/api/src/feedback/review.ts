/**
 * Human review of a run parked at `awaiting_approval`: per-hunk approve / edit / reject, gated bulk approval and
 * whole-run rejection. Every write happens in one transaction that first re-reads the run under a row lock, so a
 * review can never land on a run that a concurrent publish request already moved to `publishing`.
 *
 * Gate policy: bulk approval uses the shared eligibility gate in ./eligibility.ts (also behind the Approval Inbox
 * badge): all invariants passing in a LIVE re-check (run's pinned profile PLUS the current profile's guardrails),
 * no unresolved claims and an explicit judge acceptance.
 */
import { RETIRED_MESSAGE } from "./facts.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  checkInvariants,
  REJECTION_REASONS,
  type InvariantReport,
  type RefreshHunk,
  type RejectionReason,
} from "@maintouch/shared";
import { pages, refreshHunks, refreshRuns, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { invariantContextFor } from "../refresh/context.js";
import { hunkFromRow } from "../refresh/pipeline.js";
import { transition, type DbExecutor, type RefreshRunRow } from "../refresh/state-machine.js";
import {
  loadReviewContext,
  runTargetQueryConflicts,
  type HunkRow,
  type ReviewContext,
} from "./context.js";
import { approvalEligibility, failedPage, SNAPSHOT_FAILED, hasStaleSnapshot, STALE_MESSAGE } from "./eligibility.js";
import { deterministicClaims, recordException, supersedeReceipt, type ReviewConfirmation } from "./exceptions.js";
import { ReviewError } from "./errors.js";
import { recordRejection, type EvalCaseRow } from "./regression.js";
import type { ProposedRuleRow } from "./rules.js";

export { ReviewError } from "./errors.js";
export {
  approvalEligibility,
  hunkEligibility,
  NO_JUDGE_VERDICT_REASON,
  REJECTED_HUNK_REASON,
  runApprovalEligibility,
  type HunkEligibility,
  type HunkGateEvidence,
} from "./eligibility.js";
export type { HunkRow } from "./context.js";
export type { EvalCaseRow } from "./regression.js";
export type { ProposedRuleRow } from "./rules.js";

export const REVIEW_ACTIONS = ["approve", "edit", "reject"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export interface ReviewHunkInput {
  runId: string;
  hunkId: string;
  action: ReviewAction;
  reviewVersion?: number;
  confirmation?: ReviewConfirmation;
  /** Required to save an edit and again to sign off on that exact text. */
  editedText?: string;
  /** Required for "reject". */
  reason?: RejectionReason;
  note?: string;
}

/** A number/percent/currency the edit introduces that no Brand Fact, this page or a cited page contains. */
export interface EditWarning {
  kind: "ungrounded_number";
  sentence: string;
  detail: string;
}

export interface ReviewHunkResult {
  hunk: HunkRow;
  /** edit only: deterministic invariants of the edited hunk in page context. */
  invariantReport?: InvariantReport;
  /** edit only: ungrounded numeric tokens introduced by the edit (the edit is still saved — the reviewer decides). */
  warnings?: EditWarning[];
  /** reject only. */
  rule?: ProposedRuleRow;
  evalCase?: EvalCaseRow;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function requireVersion(current: HunkRow, expected: number) {
  if (current.reviewVersion !== expected) {
    throw new ReviewError(409, "This edit changed in another tab. Compare the latest wording before saving.", {
      hunkId: current.id,
      reviewVersion: current.reviewVersion,
      reviewStatus: current.reviewStatus,
      effectiveText: current.editedText ?? current.proposedText,
    });
  }
}

function isRejectionReason(x: unknown): x is RejectionReason {
  return typeof x === "string" && (REJECTION_REASONS as readonly string[]).includes(x);
}

function cleanNote(note: string | undefined): string | null {
  const n = note?.trim();
  return n ? n.slice(0, 2000) : null;
}

async function loadRunOrThrow(db: DbExecutor, runId: string): Promise<RefreshRunRow> {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new ReviewError(404, `refresh run ${runId} not found`);
  if (run.state !== "awaiting_approval") {
    throw new ReviewError(409, `refresh run ${runId} is "${run.state}"; hunks can only be reviewed while it is awaiting_approval`, {
      state: run.state,
    });
  }
  return run;
}

/** Re-read the run under a row lock inside the write transaction (serializes with publish / other reviews). */
async function lockAwaitingRun(tx: DbExecutor, runId: string): Promise<RefreshRunRow> {
  const [run] = await tx.select().from(refreshRuns).where(eq(refreshRuns.id, runId)).for("update");
  if (!run) throw new ReviewError(404, `refresh run ${runId} not found`);
  if (run.state !== "awaiting_approval") {
    throw new ReviewError(409, `refresh run ${runId} moved to "${run.state}" while the review was being saved`, { state: run.state });
  }
  return run;
}

async function loadPageOrThrow(db: DbExecutor, pageId: string) {
  const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
  if (!page) throw new ReviewError(404, `page ${pageId} not found`);
  return page;
}

/** Deterministic checks of an edited hunk: invariants (page context) + ungrounded new numbers (shared claim layer). */
export function checkEditedHunk(
  rc: ReviewContext,
  edited: RefreshHunk,
): { report: InvariantReport; passed: boolean; warnings: EditWarning[] } {
  const { ctx } = rc;
  const report = checkInvariants(invariantContextFor(ctx, [edited]));
  const claims = deterministicClaims(ctx, edited);
  const warnings: EditWarning[] = claims
    .filter((c) => c.status === "ungrounded")
    .map((c) => ({ kind: "ungrounded_number", sentence: c.claim, detail: c.reasoning }));
  // Judge the hunk, not the page: a pre-existing page issue (e.g. canonical mismatch) fails a check with no hunk blamed.
  return { report, passed: report.hunkPassed[0] === true, warnings };
}

/* ------------------------------------------------------------------ */
/* reviewHunk                                                          */
/* ------------------------------------------------------------------ */

/**
 * approve: retain signed-off wording and clear prior rejection.
 * edit: editedText must pass every invariant for this hunk in page context, else ReviewError 422 (details:
 *   { invariantReport, failedChecks }); ungrounded new numbers come back as `warnings` (saved anyway).
 * reject: reason required (400); writes rejection + proposed rule + regression eval case in one transaction.
 * Errors: 404 unknown run/hunk, 409 run not awaiting_approval or hunk already rejected.
 */
export async function reviewHunk(db: DbExecutor, input: ReviewHunkInput): Promise<ReviewHunkResult> {
  if (!(REVIEW_ACTIONS as readonly string[]).includes(input.action)) {
    throw new ReviewError(400, `unknown review action "${String(input.action)}" (expected ${REVIEW_ACTIONS.join(" | ")})`);
  }
  if (input.action === "reject" && !isRejectionReason(input.reason)) {
    throw new ReviewError(400, `rejecting a hunk requires a reason code (${REJECTION_REASONS.join(", ")})`, { reason: input.reason ?? null });
  }
  if (input.action === "edit" && !input.editedText?.trim()) {
    throw new ReviewError(400, "editing a hunk requires non-empty editedText");
  }
  const note = cleanNote(input.note);
  const run = await loadRunOrThrow(db, input.runId);
  const [row] = await db
    .select()
    .from(refreshHunks)
    .where(and(eq(refreshHunks.id, input.hunkId), eq(refreshHunks.refreshRunId, input.runId)));
  if (!row) throw new ReviewError(404, `hunk ${input.hunkId} not found in run ${input.runId}`);

  if (input.action === "approve" || input.action === "edit") {
    return db.transaction(async (tx) => {
      await lockAwaitingRun(tx, run.id);
      // Rule acceptance locks the workspace before switching active profiles.
      await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, run.workspaceId)).for("share");
      await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, run.pageId)).for("share");
      const rc = await loadReviewContext(tx, run.id);
      if (failedPage(rc.ctx.page)) throw new ReviewError(409, SNAPSHOT_FAILED);
      if (hasStaleSnapshot(rc.ctx)) throw new ReviewError(409, STALE_MESSAGE);
      if (rc.retiredHunks.has(row.id)) throw new ReviewError(409, RETIRED_MESSAGE);
      const current = rc.hunkRows.find((h) => h.id === row.id);
      if (!current) throw new ReviewError(404, `hunk ${row.id} disappeared`);
      const saving = input.action === "edit";
      const exception = rc.exceptions.get(row.id);
      // A repeated acknowledgement of the same approved text can safely return its prior result.
      const duplicate = !saving && current.reviewStatus === "approved" &&
        (input.editedText ?? null) === current.editedText && !exception?.required &&
        (exception ? exception.receipt?.current && input.confirmation?.fingerprint === exception.fingerprint &&
          input.confirmation.reason.trim() === exception.receipt.reason : !input.confirmation);
      if (!duplicate) requireVersion(current, input.reviewVersion ?? row.reviewVersion);
      if (!saving && (input.editedText ?? null) !== current.editedText) {
        throw new ReviewError(409, "Review the latest saved text before signing off.");
      }
      const editedText = saving ? input.editedText! : current.editedText;
      const check = checkEditedHunk(rc, { ...hunkFromRow(current), proposedText: editedText ?? current.proposedText });
      if (!check.passed) {
        const failedChecks = check.report.checks.filter((c) => !c.passed && c.offendingHunks.includes(0)).map((c) => c.id);
        throw new ReviewError(422, `text breaks deterministic invariant(s): ${failedChecks.join(", ")}`, {
          invariantReport: check.report, failedChecks, warnings: check.warnings,
        });
      }
      if (duplicate) return { hunk: current, invariantReport: check.report, warnings: check.warnings };
      if (saving) await supersedeReceipt(tx, row.id);
      else await recordException(tx, current, rc.claimsByHunkId.get(row.id) ?? [], rc.exceptions.get(row.id), input.confirmation);
      // "edited" is unsigned, including legacy rows. Only an explicit approval can ship the saved text.
      const [hunk] = await tx.update(refreshHunks)
        .set({ reviewVersion: current.reviewVersion + 1, reviewStatus: saving ? "edited" : "approved", editedText, rejectionReason: null, rejectionNote: null })
        .where(eq(refreshHunks.id, row.id)).returning();
      if (!hunk) throw new ReviewError(404, `hunk ${row.id} disappeared`);
      if (saving) await tx.update(refreshRuns).set({ autoApprovable: false }).where(eq(refreshRuns.id, run.id));
      await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId: run.id, hunkId: hunk.id, status: hunk.reviewStatus });
      return { hunk, invariantReport: check.report, warnings: check.warnings };
    });
  }

  // reject
  const reason = input.reason as RejectionReason;
  const rc = await loadReviewContext(db, run.id);
  const page = await loadPageOrThrow(db, run.pageId);
  const cannibalization = row.cannibalization.length ? row.cannibalization : await runTargetQueryConflicts(db, run.id);
  return db.transaction(async (tx) => {
    await lockAwaitingRun(tx, run.id);
    const [current] = await tx.select().from(refreshHunks).where(eq(refreshHunks.id, row.id)).for("update");
    if (!current) throw new ReviewError(404, `hunk ${row.id} disappeared`);
    requireVersion(current, input.reviewVersion ?? row.reviewVersion);
    if (current.reviewStatus === "rejected") {
      throw new ReviewError(409, `hunk ${row.id} is already rejected (${current.rejectionReason ?? "no reason"})`);
    }
    await supersedeReceipt(tx, row.id);
    const [hunk] = await tx
      .update(refreshHunks)
      .set({ reviewVersion: current.reviewVersion + 1, reviewStatus: "rejected", rejectionReason: reason, rejectionNote: note, editedText: null })
      .where(eq(refreshHunks.id, row.id))
      .returning();
    if (!hunk) throw new ReviewError(404, `hunk ${row.id} disappeared`);
    const { rule, evalCase } = await recordRejection(tx, {
      workspaceId: run.workspaceId,
      runId: run.id,
      page: { id: page.id, path: page.path, url: page.url, h1: page.h1 },
      hunkRow: current,
      claims: rc.claimsByHunkId.get(row.id) ?? [],
      reasonCode: reason,
      note,
      judgeNote: rc.verdictByHunkId.get(row.id)?.note ?? null,
      cannibalization,
      scope: "hunk",
    });
    await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId: run.id, hunkId: hunk.id, status: hunk.reviewStatus });
    return { hunk, rule, evalCase };
  });
}

/* ------------------------------------------------------------------ */
/* bulkApprove                                                         */
/* ------------------------------------------------------------------ */

export interface BulkApproveResult {
  approved: string[];
  refused: { hunkId: string; reasons: string[] }[];
  /** Retained for older clients. Overrides require individual review. */
  overridden: { hunkId: string; reasons: string[] }[];
}

/** Only clean, pending edits may be bulk approved. Evaluate under the same locks as individual approvals. */
export async function bulkApprove(
  db: DbExecutor,
  runId: string,
  opts: { hunkIds?: string[]; override?: boolean } = {},
): Promise<BulkApproveResult> {
  if (opts.override) throw new ReviewError(400, "Review blocked edits individually.");
  return db.transaction(async (tx) => {
    const run = await lockAwaitingRun(tx, runId);
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, run.workspaceId)).for("share");
    await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, run.pageId)).for("share");
    const rc = await loadReviewContext(tx, runId);
    const eligibility = approvalEligibility(rc);
    const targets = opts.hunkIds ? new Set(opts.hunkIds) : null;
    const refused: BulkApproveResult["refused"] = [];
    const approved: string[] = [];
    for (const row of rc.hunkRows) {
      if (targets ? !targets.delete(row.id) : row.reviewStatus !== "pending") continue;
      const reasons = row.reviewStatus === "pending"
        ? eligibility.get(row.id)!.reasons
        : [`hunk is already ${row.reviewStatus}`];
      if (reasons.length) refused.push({ hunkId: row.id, reasons });
      else approved.push(row.id);
    }
    for (const hunkId of targets ?? []) refused.push({ hunkId, reasons: [`hunk is not part of run ${runId}`] });
    if (approved.length) {
      await tx.update(refreshHunks)
        .set({ reviewVersion: sql`${refreshHunks.reviewVersion} + 1`, reviewStatus: "approved", rejectionReason: null, rejectionNote: null })
        .where(inArray(refreshHunks.id, approved));
      for (const hunkId of approved) {
        await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId, hunkId, status: "approved" });
      }
    }
    return { approved, refused, overridden: [] };
  });
}

/* ------------------------------------------------------------------ */
/* Close an obsolete review without teaching a rejection rule. */
export async function closeStaleDraft(db: DbExecutor, runId: string, expectedPageHash: string) {
  return db.transaction(async tx => {
    const run = await lockAwaitingRun(tx, runId);
    const [page] = await tx.select({ hash: pages.contentHash }).from(pages)
      .where(and(eq(pages.workspaceId, run.workspaceId), eq(pages.id, run.pageId))).for("share");
    if (!page || page.hash !== expectedPageHash) throw new ReviewError(409, "The saved page changed again. Reload the review.");
    if (run.baseContentHash && run.baseContentHash === page.hash) {
      throw new ReviewError(409, "The draft still matches the saved page. Review its edits individually.");
    }
    const reviewNote = run.baseContentHash
      ? "Closed because the saved page changed after drafting."
      : "Closed because the original page snapshot was unavailable.";
    await transition(tx, runId, "awaiting_approval", "rejected", { reviewNote, reviewedAt: new Date(), autoApprovable: false });
    return { runId, state: "rejected" as const, reviewNote };
  });
}

/* rejectRun                                                           */
/* ------------------------------------------------------------------ */

/**
 * The hunk that best explains a run-level rejection (it seeds the rule + regression case): reason-specific evidence
 * first (ungrounded/needs_review claims, locked-content violations, cannibalization conflicts), then a judge verdict
 * with the same reason code, then judge severity, then pending over already-reviewed, then lowest ordinal.
 */
export function representativeHunk(rc: ReviewContext, reason: RejectionReason): HunkRow | null {
  const score = (h: HunkRow): number[] => {
    const claims = rc.claimsByHunkId.get(h.id) ?? [];
    const verdict = rc.verdictByHunkId.get(h.id);
    let specific = 0;
    if (reason === "unverified_claim" || reason === "factual_error") {
      specific = claims.filter((c) => c.status === "ungrounded").length * 10 + claims.filter((c) => c.status === "needs_review").length;
    } else if (reason === "locked_cta_touched") {
      specific = h.invariantViolations.includes("locked_content_untouched") ? 1 : 0;
    } else if (reason === "cannibalization_risk") {
      specific = h.cannibalization.length ? 1 + h.cannibalization.filter((c) => c.severity === "block").length : 0;
    }
    const severity = verdict?.verdict === "reject" ? 2 : verdict?.verdict === "revise" ? 1 : 0;
    return [specific, verdict?.reasonCode === reason ? 1 : 0, severity, h.reviewStatus === "pending" ? 1 : 0];
  };
  let best: { h: HunkRow; s: number[] } | null = null;
  for (const h of rc.hunkRows) {
    const s = score(h);
    if (!best) {
      best = { h, s };
      continue;
    }
    const cmp = s.findIndex((x, i) => x !== best!.s[i]);
    if (cmp >= 0 && s[cmp]! > best.s[cmp]!) best = { h, s };
  }
  return best?.h ?? null;
}

/**
 * Rejects the whole draft: pending hunks → rejected (reason + note), one run-level rule + regression eval case seeded
 * from the most representative hunk, and awaiting_approval → rejected (reviewNote, reviewedAt) — one transaction.
 * Errors: 400 missing/invalid reason, 404 unknown run, 409 run not awaiting_approval or run without hunks.
 */
export async function rejectRun(
  db: DbExecutor,
  runId: string,
  input: { reason: RejectionReason; note?: string; versions?: Record<string, number> },
): Promise<{ rule: ProposedRuleRow; evalCase: EvalCaseRow; rejectedHunkIds: string[] }> {
  if (!isRejectionReason(input.reason)) {
    throw new ReviewError(400, `rejecting a run requires a reason code (${REJECTION_REASONS.join(", ")})`, { reason: input.reason ?? null });
  }
  const note = cleanNote(input.note);
  const run = await loadRunOrThrow(db, runId);
  const rc = await loadReviewContext(db, runId);
  const rep = representativeHunk(rc, input.reason);
  if (!rep) throw new ReviewError(409, `refresh run ${runId} has no hunks to derive a rule from`);
  const page = await loadPageOrThrow(db, run.pageId);
  const cannibalization = rep.cannibalization.length ? rep.cannibalization : await runTargetQueryConflicts(db, runId);

  return db.transaction(async (tx) => {
    await lockAwaitingRun(tx, run.id);
    const expected = input.versions ?? Object.fromEntries(rc.hunkRows.map(row => [row.id, row.reviewVersion]));
    const current = await tx.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, run.id));
    for (const row of current) requireVersion(row, expected[row.id] ?? 0);
    const rejected = await tx
      .update(refreshHunks)
      .set({ reviewVersion: sql`${refreshHunks.reviewVersion} + 1`, reviewStatus: "rejected", rejectionReason: input.reason, rejectionNote: note, editedText: null })
      .where(and(eq(refreshHunks.refreshRunId, run.id), eq(refreshHunks.reviewStatus, "pending")))
      .returning({ id: refreshHunks.id });
    const { rule, evalCase } = await recordRejection(tx, {
      workspaceId: run.workspaceId,
      runId: run.id,
      page: { id: page.id, path: page.path, url: page.url, h1: page.h1 },
      hunkRow: rep,
      claims: rc.claimsByHunkId.get(rep.id) ?? [],
      reasonCode: input.reason,
      note,
      judgeNote: rc.verdictByHunkId.get(rep.id)?.note ?? null,
      cannibalization,
      scope: "run",
    });
    await transition(tx, run.id, "awaiting_approval", "rejected", { reviewNote: note, reviewedAt: new Date() });
    for (const r of rejected) {
      await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId: run.id, hunkId: r.id, status: "rejected" });
    }
    const order = new Map(rc.hunkRows.map((h, i) => [h.id, i]));
    return { rule, evalCase, rejectedHunkIds: rejected.map((r) => r.id).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)) };
  });
}
