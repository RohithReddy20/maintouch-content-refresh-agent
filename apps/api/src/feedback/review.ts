/**
 * Human review of a run parked at `awaiting_approval`: per-hunk approve / edit / reject, gated bulk approval and
 * whole-run rejection. Every write happens in one transaction that first re-reads the run under a row lock, so a
 * review can never land on a run that a concurrent publish request already moved to `publishing`.
 *
 * Gate policy: bulk approval uses the shared eligibility gate in ./eligibility.ts (also behind the Approval Inbox
 * badge): all invariants passing in a LIVE re-check (run's pinned profile PLUS the current profile's guardrails),
 * 0 ungrounded claims, and a judge verdict that exists and is not "reject".
 */
import { and, eq, inArray } from "drizzle-orm";
import {
  checkInvariants,
  extractNewClaimTokens,
  finalizeClaims,
  REJECTION_REASONS,
  type InvariantReport,
  type RefreshHunk,
  type RejectionReason,
} from "@maintouch/shared";
import { pages, refreshHunks, refreshRuns } from "../db/schema.js";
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
import { approvalEligibility } from "./eligibility.js";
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
  /** Required for "edit": replaces the hunk's proposedText. */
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
  const tokens = extractNewClaimTokens([edited], [ctx.profile.profile.brandName]);
  const claims = finalizeClaims([], [edited], { facts: ctx.facts, pageTextByUrl: ctx.pageTextByUrl, selfUrl: ctx.page.url }, tokens);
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
 * approve: status approved (clears any edit / rejection).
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

  if (input.action === "approve") {
    return db.transaction(async (tx) => {
      await lockAwaitingRun(tx, run.id);
      const [hunk] = await tx
        .update(refreshHunks)
        .set({ reviewStatus: "approved", editedText: null, rejectionReason: null, rejectionNote: null })
        .where(eq(refreshHunks.id, row.id))
        .returning();
      if (!hunk) throw new ReviewError(404, `hunk ${row.id} disappeared`);
      await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId: run.id, hunkId: hunk.id, status: hunk.reviewStatus });
      return { hunk };
    });
  }

  if (input.action === "edit") {
    const editedText = input.editedText!;
    const rc = await loadReviewContext(db, run.id);
    const check = checkEditedHunk(rc, { ...hunkFromRow(row), proposedText: editedText });
    if (!check.passed) {
      const failedChecks = check.report.checks.filter((c) => !c.passed && c.offendingHunks.includes(0)).map((c) => c.id);
      throw new ReviewError(422, `edited text breaks deterministic invariant(s): ${failedChecks.join(", ")}`, {
        invariantReport: check.report,
        failedChecks,
        warnings: check.warnings,
      });
    }
    return db.transaction(async (tx) => {
      await lockAwaitingRun(tx, run.id);
      const [hunk] = await tx
        .update(refreshHunks)
        .set({ reviewStatus: "edited", editedText, rejectionReason: null, rejectionNote: null })
        .where(eq(refreshHunks.id, row.id))
        .returning();
      if (!hunk) throw new ReviewError(404, `hunk ${row.id} disappeared`);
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
    if (current.reviewStatus === "rejected") {
      throw new ReviewError(409, `hunk ${row.id} is already rejected (${current.rejectionReason ?? "no reason"})`);
    }
    const [hunk] = await tx
      .update(refreshHunks)
      .set({ reviewStatus: "rejected", rejectionReason: reason, rejectionNote: note, editedText: null })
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
  /** Hunks approved only because override === true, with the gate reasons that were overridden. */
  overridden: { hunkId: string; reasons: string[] }[];
}

/**
 * Approves pending hunks (all pending by default, or `hunkIds`). Refuses — per hunk, with the reasons from
 * `approvalEligibility` — hunks that are not clean-approvable (invariant failure, ungrounded claim, judge "reject"
 * verdict, or no judge verdict), unless override === true. Hunks that are not pending (or not in the run) are always
 * refused. Errors: 404 unknown run, 409 run not awaiting_approval.
 */
export async function bulkApprove(
  db: DbExecutor,
  runId: string,
  opts: { hunkIds?: string[]; override?: boolean } = {},
): Promise<BulkApproveResult> {
  const run = await loadRunOrThrow(db, runId);
  const rc = await loadReviewContext(db, runId);
  const byId = new Map(rc.hunkRows.map((h) => [h.id, h]));

  // Same gate as the inbox badge: live re-check of the shipping set with the union guardrails, claims, judge verdict.
  const eligibility = approvalEligibility(rc);

  const targets = opts.hunkIds ?? rc.hunkRows.filter((h) => h.reviewStatus === "pending").map((h) => h.id);
  const refused: BulkApproveResult["refused"] = [];
  const overridden: BulkApproveResult["overridden"] = [];
  const toApprove: string[] = [];
  for (const hunkId of [...new Set(targets)]) {
    const row = byId.get(hunkId);
    if (!row) {
      refused.push({ hunkId, reasons: [`hunk is not part of run ${runId}`] });
      continue;
    }
    if (row.reviewStatus !== "pending") {
      refused.push({ hunkId, reasons: [`hunk is already ${row.reviewStatus}`] });
      continue;
    }
    const { reasons } = eligibility.get(row.id)!;
    if (reasons.length && opts.override !== true) {
      refused.push({ hunkId, reasons });
      continue;
    }
    if (reasons.length) overridden.push({ hunkId, reasons });
    toApprove.push(hunkId);
  }

  const approved = toApprove.length
    ? await db.transaction(async (tx) => {
        await lockAwaitingRun(tx, run.id);
        const rows = await tx
          .update(refreshHunks)
          .set({ reviewStatus: "approved", editedText: null, rejectionReason: null, rejectionNote: null })
          .where(and(inArray(refreshHunks.id, toApprove), eq(refreshHunks.refreshRunId, run.id), eq(refreshHunks.reviewStatus, "pending")))
          .returning({ id: refreshHunks.id });
        for (const r of rows) {
          await emitEvent(tx, { type: "hunk.reviewed", workspaceId: run.workspaceId, runId: run.id, hunkId: r.id, status: "approved" });
        }
        return rows.map((r) => r.id);
      })
    : [];
  const approvedSet = new Set(approved);
  for (const id of toApprove) {
    if (!approvedSet.has(id)) refused.push({ hunkId: id, reasons: ["hunk was reviewed concurrently; no longer pending"] });
  }
  const order = new Map(rc.hunkRows.map((h, i) => [h.id, i]));
  const byOrdinal = (a: string, b: string) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9);
  return {
    approved: approved.sort(byOrdinal),
    refused: refused.sort((a, b) => byOrdinal(a.hunkId, b.hunkId)),
    overridden: overridden.filter((o) => approvedSet.has(o.hunkId)).sort((a, b) => byOrdinal(a.hunkId, b.hunkId)),
  };
}

/* ------------------------------------------------------------------ */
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
  input: { reason: RejectionReason; note?: string },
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
    const rejected = await tx
      .update(refreshHunks)
      .set({ reviewStatus: "rejected", rejectionReason: input.reason, rejectionNote: note, editedText: null })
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
