/**
 * LLM-as-judge (tier "strong" — a different model than the "standard" drafter, to reduce self-preference bias)
 * plus the deterministic eval gate. Scores come only from the judge's output; the gate is pure arithmetic.
 */
import {
  JudgeOutputSchema,
  RUBRIC_DIMENSIONS,
  summarizeClaims,
  type CannibalizationConflict,
  type ClaimVerification,
  type EvalResult,
  type InvariantReport,
  type JudgeOutput,
  type RefreshHunk,
  type RubricDimension,
} from "@maintouch/shared";
import type { LlmProvider } from "../llm/types.js";
import type { RefreshContext } from "./context.js";
import { callInfo, type LlmCallInfo, type StepMeta } from "./drafter.js";
import { buildJudgePrompt } from "./prompts.js";

/**
 * Gate thresholds (spec: deterministic pass AND zero ungrounded claims AND zero judge "reject" verdicts AND
 * mean ≥ 3.5 AND every dimension ≥ 3).
 */
export const GATE_MIN_OVERALL = 3.5;
export const GATE_MIN_DIMENSION = 3;

export class JudgeOutputError extends Error {
  override name = "JudgeOutputError";
}

/**
 * Structural checks the Zod schema can't express. Missing or duplicated rubric dimensions throw (the step is
 * retried — scores are never filled in). Verdicts for out-of-range hunk indices are dropped; duplicates keep the first.
 */
export function normalizeJudgeOutput(
  judge: JudgeOutput,
  hunkCount: number,
): { judge: JudgeOutput; missingVerdicts: number[]; droppedVerdicts: number[] } {
  const byDim = new Map<RubricDimension, JudgeOutput["scores"][number]>();
  for (const s of judge.scores) {
    if (byDim.has(s.dimension)) throw new JudgeOutputError(`judge returned dimension "${s.dimension}" more than once`);
    byDim.set(s.dimension, s);
  }
  const missing = RUBRIC_DIMENSIONS.filter((d) => !byDim.has(d));
  if (missing.length) throw new JudgeOutputError(`judge omitted rubric dimension(s): ${missing.join(", ")}`);

  const droppedVerdicts: number[] = [];
  const seen = new Set<number>();
  const hunkVerdicts = judge.hunkVerdicts.filter((v) => {
    if (v.hunkIndex >= hunkCount || seen.has(v.hunkIndex)) {
      droppedVerdicts.push(v.hunkIndex);
      return false;
    }
    seen.add(v.hunkIndex);
    return true;
  });
  hunkVerdicts.sort((a, b) => a.hunkIndex - b.hunkIndex);
  const missingVerdicts = Array.from({ length: hunkCount }, (_, i) => i).filter((i) => !seen.has(i));

  return {
    judge: { ...judge, scores: RUBRIC_DIMENSIONS.map((d) => byDim.get(d)!), hunkVerdicts },
    missingVerdicts,
    droppedVerdicts,
  };
}

/** Deterministic gate over judge scores + invariant report + finalized claims. Pure. */
export function computeEvalGate(
  judge: JudgeOutput,
  invariantReport: InvariantReport,
  claims: ClaimVerification[],
): EvalResult {
  const summary = summarizeClaims(claims);
  const scores = judge.scores.map((s) => s.score);
  const overallScore = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;

  const gateReasons: string[] = [];
  if (!invariantReport.passed) {
    const failed = invariantReport.checks.filter((c) => !c.passed).map((c) => c.id);
    gateReasons.push(`deterministic invariants failed: ${failed.join(", ") || "(report marked failed)"}`);
  }
  if (summary.ungrounded > 0) gateReasons.push(`${summary.ungrounded} ungrounded claim(s)`);
  // Observer decision 2 (evals/report.md §9.3): a page cannot pass while the judge rejects any of its hunks, however
  // high the mean score (round-1 how-to-do-seo-yourself passed at 4.0 with hunks the judge wanted changed).
  const rejected = judge.hunkVerdicts.filter((v) => v.verdict === "reject").map((v) => v.hunkIndex);
  if (rejected.length > 0) {
    gateReasons.push(`judge rejected ${rejected.length} hunk(s): ${rejected.map((i) => `#${i}`).join(", ")}`);
  }
  if (overallScore < GATE_MIN_OVERALL) {
    gateReasons.push(`overall judge score ${overallScore.toFixed(2)} < ${GATE_MIN_OVERALL}`);
  }
  for (const s of judge.scores) {
    if (s.score < GATE_MIN_DIMENSION) gateReasons.push(`${s.dimension} scored ${s.score} < ${GATE_MIN_DIMENSION}`);
  }
  if (scores.length !== RUBRIC_DIMENSIONS.length) {
    gateReasons.push(`judge returned ${scores.length}/${RUBRIC_DIMENSIONS.length} rubric dimensions`);
  }

  return {
    judge,
    overallScore,
    deterministicPassed: invariantReport.passed,
    ungroundedClaims: summary.ungrounded,
    needsReviewClaims: summary.needs_review,
    passed: gateReasons.length === 0,
    gateReasons,
  };
}

export interface JudgeExtras {
  cannibalization?: CannibalizationConflict[][];
  extraChecks?: string[];
}

export interface JudgeRefreshResult {
  eval: EvalResult;
  llm: LlmCallInfo;
  missingVerdicts: number[];
  droppedVerdicts: number[];
}

export async function judgeRefresh(
  llm: LlmProvider,
  ctx: RefreshContext,
  hunks: RefreshHunk[],
  invariantReport: InvariantReport,
  claims: ClaimVerification[],
  meta: StepMeta,
  extras: JudgeExtras = {},
): Promise<JudgeRefreshResult> {
  const parts = buildJudgePrompt(ctx.profile.profile, ctx.facts, {
    page: ctx.page,
    hunks,
    invariantReport,
    claims,
    cannibalization: extras.cannibalization,
    extraChecks: extras.extraChecks,
    priority: ctx.priority,
    gsc: ctx.gsc,
    gscMode: ctx.workspace.gscMode,
    aeoEvidence: ctx.aeoEvidence,
  });
  const res = await llm.generateStructured({
    ...parts,
    tier: "strong",
    schema: JudgeOutputSchema,
    schemaName: "JudgeOutput",
    maxTokens: 6000,
    meta: { ...meta, purpose: "judge" },
  });
  const norm = normalizeJudgeOutput(res.data, hunks.length);
  return {
    eval: computeEvalGate(norm.judge, invariantReport, claims),
    llm: callInfo(res),
    missingVerdicts: norm.missingVerdicts,
    droppedVerdicts: norm.droppedVerdicts,
  };
}
