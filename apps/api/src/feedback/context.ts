/**
 * Persisted-state loaders shared by review, rejection and the eval runner. Nothing here is cached between calls.
 */
import { editedConcerns, reviewExceptionsFor, type ExceptionState } from "./exceptions.js";
import { checkRetiredClaim } from "../refresh/retired.js";
import { retiredCitations } from "./facts.js";
import { and, asc, desc, eq } from "drizzle-orm";
import {
  CannibalizationConflictSchema,
  JudgeOutputSchema,
  recheckClaimEvidence,
  urlKey,
  type BrandProfile,
  type CannibalizationConflict,
  type ClaimVerification,
  type JudgeOutput,
  type RefreshHunk,
} from "@maintouch/shared";
import { z } from "zod";
import { claimVerifications, evalRuns, refreshHunks, runSteps } from "../db/schema.js";
import {
  applyRetirements,
  loadActiveProfile,
  loadRefreshContext,
  lockedAnchorsFor,
  lockedPathsFor,
  type ActiveBrandProfile,
  type RefreshContext,
} from "../refresh/context.js";
import { hunkFromRow, loadHunkRows } from "../refresh/pipeline.js";
import type { DbExecutor } from "../refresh/state-machine.js";

export type HunkRow = typeof refreshHunks.$inferSelect;
type ClaimRow = typeof claimVerifications.$inferSelect;
export type HunkVerdict = JudgeOutput["hunkVerdicts"][number];

const uniq = <T>(xs: Iterable<T>): T[] => [...new Set(xs)];

/**
 * Overlay a brand profile's deterministic guardrails (locked paths/sections, banned claims) on a run context.
 * "union" keeps the run's pinned guardrails and adds the other profile's (review gates: a rule accepted after the
 * draft was written still blocks approval). "replace" swaps the profile entirely (regression replays: what does the
 * CURRENT profile catch?).
 */
export function withGuardrails(ctx: RefreshContext, profile: ActiveBrandProfile | null, mode: "union" | "replace"): RefreshContext {
  if (!profile) return ctx;
  const p: BrandProfile = profile.profile;
  if (mode === "replace") {
    return {
      ...ctx,
      profile,
      lockedPaths: lockedPathsFor(p),
      lockedAnchors: lockedAnchorsFor(ctx.page, p),
      bannedClaims: [...p.bannedClaims],
    };
  }
  return {
    ...ctx,
    lockedPaths: uniq([...ctx.lockedPaths, ...lockedPathsFor(p)]),
    lockedAnchors: uniq([...ctx.lockedAnchors, ...lockedAnchorsFor(ctx.page, p)]),
    bannedClaims: uniq([...ctx.bannedClaims, ...p.bannedClaims]),
  };
}

export function claimFromRow(c: ClaimRow, hunkIndex: number): ClaimVerification {
  return {
    hunkIndex,
    claim: c.claim,
    claimType: c.claimType,
    status: c.status,
    factId: c.factId,
    sourceUrl: c.sourceUrl,
    evidenceSnippet: c.evidenceSnippet,
    reasoning: c.reasoning,
    evidenceVerbatim: c.evidenceVerbatim,
    downgradedFrom: c.downgradedFrom,
    origin: c.origin,
  };
}

/** The hunk as it would ship: an edited hunk's editedText replaces proposedText. */
export function effectiveHunk(row: HunkRow): RefreshHunk {
  const h = hunkFromRow(row);
  return row.editedText !== null ? { ...h, proposedText: row.editedText } : h;
}

/** Judge output of the run's latest eval_runs row (null when the run was never judged or the row is malformed). */
export async function latestJudge(db: DbExecutor, runId: string): Promise<JudgeOutput | null> {
  const [row] = await db
    .select({ judge: evalRuns.judge })
    .from(evalRuns)
    .where(eq(evalRuns.refreshRunId, runId))
    .orderBy(desc(evalRuns.createdAt))
    .limit(1);
  if (!row) return null;
  const parsed = JudgeOutputSchema.safeParse(row.judge);
  return parsed.success ? parsed.data : null;
}

/** Run-level target-query conflicts recorded by the latest successful drafting step. */
export async function runTargetQueryConflicts(db: DbExecutor, runId: string): Promise<CannibalizationConflict[]> {
  const [row] = await db
    .select({ output: runSteps.output })
    .from(runSteps)
    .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, "drafting"), eq(runSteps.status, "succeeded")))
    .orderBy(desc(runSteps.startedAt))
    .limit(1);
  const out = row?.output as { cannibalization?: { targetQueryConflicts?: unknown } } | null | undefined;
  const parsed = z.array(CannibalizationConflictSchema).safeParse(out?.cannibalization?.targetQueryConflicts);
  return parsed.success ? parsed.data : [];
}

export interface ReviewContext {
  /** Run context (pinned profile) with the current active profile's guardrails unioned in. */
  ctx: RefreshContext;
  current: ActiveBrandProfile | null;
  retiredHunks: Set<string>;
  exceptions: Map<string, ExceptionState>;
  /** All hunks of the run in ordinal order (index = judge/claim hunkIndex). */
  hunkRows: HunkRow[];
  claimsByHunkId: Map<string, ClaimVerification[]>;
  verdictByHunkId: Map<string, HunkVerdict>;
}

export async function loadReviewContext(db: DbExecutor, runId: string): Promise<ReviewContext> {
  const base = await loadRefreshContext(db, runId);
  const current = await loadActiveProfile(db, base.run.workspaceId);
  const ctx = withGuardrails(applyRetirements(base, current), current, "union");
  const active = base.run.state === "awaiting_approval" || base.run.state === "publishing";
  const hunkRows = await loadHunkRows(db, runId);
  const indexById = new Map(hunkRows.map((h, i) => [h.id, i]));
  const claimsByHunkId = new Map<string, ClaimVerification[]>();
  const claimRows = await db
    .select()
    .from(claimVerifications)
    .where(eq(claimVerifications.refreshRunId, runId))
    // Same order as run detail, so gate reasons that list claims are deterministic.
    .orderBy(asc(claimVerifications.createdAt), asc(claimVerifications.id));
  for (const c of claimRows) {
    const i = indexById.get(c.hunkId);
    if (i === undefined || (!active && hunkRows[i]!.editedText !== null)) continue;
    claimsByHunkId.set(c.hunkId, [...(claimsByHunkId.get(c.hunkId) ?? []), claimFromRow(c, i)]);
  }
  // Recheck waiting drafts against their saved quotations without rewriting historical runs.
  if (active) {
    const retired = new Set(current?.retiredFactIds);
    const pages = new Map(Object.entries(base.pageTextByUrl).map(([url, text]) => [urlKey(url, base.page.url), text]));
    hunkRows.forEach((row, i) => {
      const prior = claimsByHunkId.get(row.id) ?? [];
      const original = row.editedText === null ? effectiveHunk(row) : hunkFromRow(row);
      const originalChecks = recheckClaimEvidence(original, i, prior, base.page.url, pages);
      const checked = row.editedText === null ? originalChecks : editedConcerns(ctx, row, originalChecks);
      claimsByHunkId.set(row.id, checked.map(c => checkRetiredClaim(c, retired)));
    });
  }
  const judge = await latestJudge(db, runId);
  const verdictByHunkId = new Map<string, HunkVerdict>();
  for (const v of judge?.hunkVerdicts ?? []) {
    const row = hunkRows[v.hunkIndex];
    if (row && row.editedText === null && !verdictByHunkId.has(row.id)) verdictByHunkId.set(row.id, v);
  }
  const retiredHunks = active
    ? await retiredCitations(db, runId, current?.retiredFactIds ?? []) : new Set<string>();
  const exceptions = await reviewExceptionsFor(db, ctx, hunkRows, claimsByHunkId);
  return { ctx, current, retiredHunks, exceptions, hunkRows, claimsByHunkId, verdictByHunkId };
}
