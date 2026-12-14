/**
 * Surgical Hunk Drafter (spec §2.4): one structured LLM call producing section-level hunks, then at most ONE
 * targeted repair call for hunks that fail anchor/verbatim matching or drop links. Both the first-pass and the
 * post-repair invariant reports are returned so the eval report can show first-pass failure rates honestly.
 */
import { z } from "zod";
import {
  checkInvariants,
  DraftOutputSchema,
  type DraftInputs,
  findCannibalization,
  locateHunks,
  slugText,
  RefreshHunkSchema,
  type DraftOutput,
  type InvariantId,
  type InvariantReport,
  type LocateError,
  type RefreshHunk,
} from "@maintouch/shared";
import type { LlmCallMeta, LlmProvider, LlmResult, LlmUsage } from "../llm/types.js";
import { invariantContextFor, type RefreshContext } from "./context.js";
import { buildDraftPrompt, buildRepairPrompt, type CompetingPage, type DraftPromptInput, type RepairItem } from "./prompts.js";

/** Attribution fields every refresh LLM call carries; `purpose` is set by the caller module. */
export type StepMeta = Omit<LlmCallMeta, "purpose">;

export interface LlmCallInfo {
  provider: LlmResult<unknown>["provider"];
  engine: string;
  model: string;
  usage: LlmUsage;
}

export function callInfo(r: LlmResult<unknown>): LlmCallInfo {
  return { provider: r.provider, engine: r.engine, model: r.model, usage: r.usage };
}

export const RepairOutputSchema = z.object({
  repairs: z.array(z.object({ hunkIndex: z.number().int().min(0), hunk: RefreshHunkSchema })),
});
export type RepairOutput = z.infer<typeof RepairOutputSchema>;

/** Invariants the repair pass is allowed to fix (mechanical copy/link errors, not judgement calls). */
export const REPAIRABLE_CHECKS: readonly InvariantId[] = ["structure_and_anchor_match", "internal_links_preserved"];

export interface RepairRecord {
  attempted: boolean;
  /** Hunk indices sent for repair, with the errors that triggered it and the pre-repair hunk. */
  items: { hunkIndex: number; errors: string[]; before: RefreshHunk }[];
  /** Indices actually replaced by the repair output. */
  replaced: number[];
  /** Repair entries the model returned for indices that were not requested (ignored). */
  ignored: number[];
  llm: LlmCallInfo | null;
  /** Set when the repair call itself failed; the first-pass hunks are kept. */
  error: string | null;
}

export interface DraftHunksResult {
  /** Final draft (after repair, if any). */
  draft: DraftOutput;
  /** The drafting call. */
  llm: LlmCallInfo;
  initialDraft: DraftOutput;
  initialReport: InvariantReport;
  finalReport: InvariantReport;
  initialLocateErrors: LocateError[];
  finalLocateErrors: LocateError[];
  repair: RepairRecord;
}

/** Record what was supplied after source and retirement checks. Never copy query text. */
export function summarizeDraftInputs(ctx: RefreshContext): DraftInputs {
  const strikingQueries = ctx.priority?.strikingQueries.length ?? 0;
  return {
    facts: ctx.facts.length,
    searchSource: ctx.gsc?.source ?? (strikingQueries ? ctx.priority?.gscSource ?? ctx.workspace.gscMode : null),
    comparison: !ctx.gsc ? "none" : ctx.gsc.comparable === false ? "incomplete" : "available",
    strikingQueries,
    prompts: ctx.aeoEvidence.length,
    answerSamples: ctx.aeoEvidence.flatMap(p => p.perEngine).reduce((sum, engine) => sum + engine.runs, 0),
  };
}

export function draftPromptInput(ctx: RefreshContext, now: Date): DraftPromptInput {
  return {
    page: ctx.page,
    lockedAnchors: ctx.lockedAnchors,
    profile: ctx.profile.profile,
    facts: ctx.facts,
    siteIndex: ctx.siteIndex,
    diffBudget: ctx.workspace.diffBudget,
    priority: ctx.priority,
    gsc: ctx.gsc,
    gscMode: ctx.workspace.gscMode,
    aeoEvidence: ctx.aeoEvidence,
    competingPages: competingPagesFor(ctx),
    now,
  };
}

/** Sibling pages overlapping this page's title/H1/slug (strongest first, max 8) — fed to the drafter (prompt v2). */
export function competingPagesFor(ctx: RefreshContext, max = 8): CompetingPage[] {
  const candidates = [ctx.page.title, ctx.page.h1, slugText(ctx.page.path)].filter((x) => x.trim());
  const titleByUrl = new Map(ctx.corpus.map((p) => [p.url, p.title]));
  const seen = new Set<string>();
  const out: CompetingPage[] = [];
  for (const c of findCannibalization(candidates, ctx.page.url, ctx.corpus)) {
    if (seen.has(c.competingUrl)) continue;
    seen.add(c.competingUrl);
    out.push({ url: c.competingUrl, title: titleByUrl.get(c.competingUrl) ?? "", matchedOn: `${c.matchedField} "${c.matchedText}"`, severity: c.severity });
    if (out.length >= max) break;
  }
  return out;
}

/** Run the shared deterministic checks for a hunk set against the page snapshot in ctx. */
export function evaluateHunks(ctx: RefreshContext, hunks: RefreshHunk[]): { report: InvariantReport; locateErrors: LocateError[] } {
  return {
    report: checkInvariants(invariantContextFor(ctx, hunks)),
    locateErrors: locateHunks(ctx.page.sections, hunks).errors,
  };
}

/** Hunks failing a repairable invariant (or not locatable), with human-readable errors for the repair prompt. */
export function repairCandidates(
  ctx: RefreshContext,
  hunks: RefreshHunk[],
  report: InvariantReport,
  locateErrors: LocateError[],
): RepairItem[] {
  const errors = new Map<number, string[]>();
  const add = (i: number, msg: string) => errors.set(i, [...(errors.get(i) ?? []), msg]);
  for (const e of locateErrors) add(e.hunkIndex, `${e.reason}: ${e.detail}`);
  for (const check of report.checks) {
    if (check.passed || !REPAIRABLE_CHECKS.includes(check.id)) continue;
    for (const i of check.offendingHunks) add(i, `${check.id} failed: ${check.details}`);
  }
  const sectionByAnchor = new Map(ctx.page.sections.map((s) => [s.anchor, s]));
  return [...errors.entries()]
    .filter(([i]) => i >= 0 && i < hunks.length)
    .sort((a, b) => a[0] - b[0])
    .map(([hunkIndex, errs]) => {
      const hunk = hunks[hunkIndex]!;
      return {
        hunkIndex,
        hunk,
        errors: [...new Set(errs)],
        sectionBody: sectionByAnchor.get(hunk.anchor)?.markdown ?? null,
      };
    });
}

export async function draftHunks(
  llm: LlmProvider,
  ctx: RefreshContext,
  meta: StepMeta,
  opts: { now?: Date; repair?: boolean } = {},
): Promise<DraftHunksResult> {
  const input = draftPromptInput(ctx, opts.now ?? new Date());
  const parts = buildDraftPrompt(input);
  const res = await llm.generateStructured({
    ...parts,
    tier: "standard",
    schema: DraftOutputSchema,
    schemaName: "DraftOutput",
    maxTokens: 8000,
    meta: { ...meta, purpose: "draft_hunks" },
  });
  const initialDraft = res.data;
  const initial = evaluateHunks(ctx, initialDraft.hunks);

  const repair: RepairRecord = { attempted: false, items: [], replaced: [], ignored: [], llm: null, error: null };
  let finalHunks = initialDraft.hunks;
  let final = initial;

  const candidates = opts.repair === false ? [] : repairCandidates(ctx, initialDraft.hunks, initial.report, initial.locateErrors);
  if (candidates.length > 0) {
    repair.attempted = true;
    repair.items = candidates.map((c) => ({ hunkIndex: c.hunkIndex, errors: c.errors, before: c.hunk }));
    try {
      const rp = buildRepairPrompt(input, candidates);
      const fix = await llm.generateStructured({
        ...rp,
        tier: "standard",
        schema: RepairOutputSchema,
        schemaName: "RepairOutput",
        maxTokens: 6000,
        meta: { ...meta, purpose: "repair_hunks" },
      });
      repair.llm = callInfo(fix);
      const requested = new Set(candidates.map((c) => c.hunkIndex));
      const next = [...initialDraft.hunks];
      for (const r of fix.data.repairs) {
        if (!requested.has(r.hunkIndex)) {
          repair.ignored.push(r.hunkIndex);
          continue;
        }
        next[r.hunkIndex] = r.hunk;
        if (!repair.replaced.includes(r.hunkIndex)) repair.replaced.push(r.hunkIndex);
      }
      repair.replaced.sort((a, b) => a - b);
      finalHunks = next;
      final = evaluateHunks(ctx, finalHunks);
    } catch (err) {
      repair.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }

  // Keep the raw response for the audit trail. Only literal no-ops are safe to discard:
  // a Markdown-only change, even whitespace, can change the rendered page.
  const changed = finalHunks.filter((h) => h.originalText !== h.proposedText);
  if (changed.length !== finalHunks.length) final = evaluateHunks(ctx, changed);
  const draft: DraftOutput = { ...initialDraft, hunks: changed };
  if (finalHunks.length && !changed.length) {
    draft.summary = "The proposed text already matches the page.";
    draft.noChangeReason = "Every proposed edit for " + ctx.page.path.slice(0, 460) + " repeated the original text exactly.";
    draft.targetQueries = [];
  }
  return {
    draft,
    llm: callInfo(res),
    initialDraft,
    initialReport: initial.report,
    finalReport: final.report,
    initialLocateErrors: initial.locateErrors,
    finalLocateErrors: final.locateErrors,
    repair,
  };
}
