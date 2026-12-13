import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { containsVerbatim, extractNewClaimTokens, finalizeClaims, urlKey, type ClaimVerification, type RefreshHunk } from "@maintouch/shared";
import { reviewExceptions } from "../db/schema.js";
import type { RefreshContext } from "../refresh/context.js";
import { hunkFromRow } from "../refresh/pipeline.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { HunkRow } from "./context.js";
import { ReviewError } from "./errors.js";

export const EXCEPTION_REQUIRED = "Review the unresolved claims and record why the wording is safe before approving.";
export const EXCEPTION_EXPIRED = "The wording or supporting evidence changed. Reopen the edit and review it again.";

export interface ReviewConfirmation {
  fingerprint: string;
  reason: string;
}

export interface ExceptionState {
  fingerprint: string;
  concerns: { text: string; reason: string; sourceUrl: string | null; quote: string | null }[];
  required: boolean;
  receipt: { reason: string; at: string; current: boolean } | null;
}

const digest = (str: string) => createHash("sha256").update(str).digest("hex");

export function deterministicClaims(ctx: RefreshContext, edited: RefreshHunk) {
  const tokens = extractNewClaimTokens([edited], [ctx.profile.profile.brandName]);
  return finalizeClaims([], [edited], { facts: ctx.facts, pageTextByUrl: ctx.pageTextByUrl, selfUrl: ctx.page.url }, tokens);
}

function citedIds(row: HunkRow, claims: ClaimVerification[]) {
  const ids = new Set(claims.flatMap(c => c.factId ? [c.factId] : []));
  for (const match of row.evidenceSignals.join(" ").matchAll(/\bfact:\s*([a-f0-9-]{36})\b/gi)) ids.add(match[1]!.toLowerCase());
  return [...ids].sort();
}

/** Recompute the basis from trusted rows, never from the browser's description of the problem. */
export async function reviewExceptionsFor(
  db: DbExecutor, ctx: RefreshContext, rows: HunkRow[], checked: Map<string, ClaimVerification[]>,
) {
  const active = ctx.run.state === "awaiting_approval" || ctx.run.state === "publishing";
  const results = new Map<string, ExceptionState>();
  const receipts = rows.some(r => r.reviewStatus === "approved")
    ? await db.select().from(reviewExceptions).where(and(eq(reviewExceptions.refreshRunId, ctx.run.id), isNull(reviewExceptions.supersededAt)))
    : [];
  const byId = new Map(receipts.map(r => [r.hunkId, r]));
  const hashes = new Map<string, string | null>();
  const sourceHashes = (urls: string[]) => [...new Set(urls)].sort().map(url => {
    const key = urlKey(url, ctx.page.url);
    if (!hashes.has(key)) {
      const page = ctx.pageTextByUrl[url] ?? Object.entries(ctx.pageTextByUrl).find(([u]) => urlKey(u, ctx.page.url) === key)?.[1];
      hashes.set(key, page === undefined ? null : digest(page));
    }
    return [key, hashes.get(key), ctx.unavailableSources?.[url] ?? null];
  });
  for (const row of rows) {
    const receipt = byId.get(row.id);
    if (!active && !receipt) continue;
    const claims = checked.get(row.id) ?? [];
    const problems = claims.filter(c => c.status !== "verified");
    if (!problems.length && !receipt) continue;
    const concerns = problems.map(c => ({
      text: c.claim, reason: c.reasoning.split(" Verifier said:")[0]!,
      sourceUrl: c.sourceUrl, quote: c.evidenceSnippet,
    }));
    const fingerprint = active ? digest(JSON.stringify({
      version: 1, ws: ctx.workspace.id, run: ctx.run.id, hunk: row.id, page: ctx.page.contentHash,
      original: row.originalText, wording: row.editedText ?? row.proposedText, edited: row.editedText !== null,
      evidence: claims.map(c => [c.claim, c.status, c.sourceUrl, c.factId, c.evidenceSnippet, c.evidenceVerbatim, c.reasoning]),
      facts: citedIds(row, claims),
      sources: sourceHashes([...row.citedUrls, ...claims.flatMap(c => c.sourceUrl ? [c.sourceUrl] : [])]),
    })) : receipt!.fingerprint;
    const current = receipt?.fingerprint === fingerprint && row.reviewStatus === "approved";
    results.set(row.id, {
      fingerprint, concerns, required: active && !current,
      receipt: receipt ? { reason: receipt.reason, at: receipt.createdAt.toISOString(), current } : null,
    });
  }
  return results;
}

/** Edited wording never inherits a verification. Retain still-present unresolved text and run local checks again. */
export function editedConcerns(ctx: RefreshContext, row: HunkRow, prior: ClaimVerification[]) {
  const wording = row.editedText!;
  const retained = prior.filter(c => c.status !== "verified" &&
    (wording === row.proposedText || containsVerbatim(wording, c.claim)));
  const current = deterministicClaims(ctx, { ...hunkFromRow(row), proposedText: wording });
  return [...retained, ...current.filter(c => c.status !== "verified" && !retained.some(old => old.claim === c.claim))];
}

export async function supersedeReceipt(db: DbExecutor, hunkId: string) {
  await db.update(reviewExceptions).set({ supersededAt: new Date() })
    .where(and(eq(reviewExceptions.hunkId, hunkId), isNull(reviewExceptions.supersededAt)));
}

export async function recordException(
  tx: DbExecutor, row: HunkRow, checked: ClaimVerification[], state: ExceptionState | undefined,
  confirmation: ReviewConfirmation | undefined,
) {
  if (confirmation && confirmation.fingerprint !== state?.fingerprint) throw new ReviewError(409, EXCEPTION_EXPIRED);
  if (!state?.required) return;
  if (!confirmation?.reason.trim() || confirmation.reason.trim().length > 500) {
    throw new ReviewError(409, EXCEPTION_REQUIRED);
  }
  await supersedeReceipt(tx, row.id);
  await tx.insert(reviewExceptions).values({
    refreshRunId: row.refreshRunId, hunkId: row.id, fingerprint: state.fingerprint,
    wording: row.editedText ?? row.proposedText, reason: confirmation.reason.trim(),
    concerns: state.concerns.map(c => c.text), factIds: citedIds(row, checked),
  });
}
