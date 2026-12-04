import { describe, expect, it } from "vitest";
import {
  RUBRIC_DIMENSIONS,
  type ClaimVerification,
  type InvariantReport,
  type JudgeOutput,
  type RubricDimension,
} from "@maintouch/shared";
import { MockProvider } from "../llm/mock.js";
import { computeEvalGate, GATE_MIN_DIMENSION, GATE_MIN_OVERALL, judgeRefresh, JudgeOutputError, normalizeJudgeOutput } from "./judge.js";
import { cannedDraft, cannedJudge, memoryContext } from "./test-fixtures.js";

function judgeWith(scores: Partial<Record<RubricDimension, number>>, base = 4): JudgeOutput {
  return {
    scores: RUBRIC_DIMENSIONS.map((dimension) => ({ dimension, score: scores[dimension] ?? base, justification: "x" })),
    hunkVerdicts: [{ hunkIndex: 0, verdict: "accept", reasonCode: null, note: "" }],
    failureModes: [],
    critique: "x",
  };
}

const passingReport: InvariantReport = {
  passed: true,
  checks: [],
  diffRatio: 0.1,
  hunkPassed: [true],
};

const failingReport: InvariantReport = {
  passed: false,
  checks: [
    { id: "internal_links_preserved", passed: false, details: "hunk 0 dropped /x", offendingHunks: [0] },
    { id: "diff_budget", passed: true, details: "ok", offendingHunks: [] },
  ],
  diffRatio: 0.1,
  hunkPassed: [false],
};

function claim(status: ClaimVerification["status"]): ClaimVerification {
  return {
    hunkIndex: 0,
    claim: "c",
    claimType: "numeric",
    status,
    factId: null,
    sourceUrl: null,
    evidenceSnippet: null,
    reasoning: "",
    evidenceVerbatim: false,
    downgradedFrom: null,
    origin: "llm",
  };
}

describe("computeEvalGate", () => {
  it("passes when invariants pass, no ungrounded claims, mean ≥ 3.5 and every dimension ≥ 3", () => {
    const r = computeEvalGate(judgeWith({ surgical_scope: 3, seo_aeo_value: 3 }), passingReport, [claim("verified"), claim("needs_review")]);
    expect(r.overallScore).toBeCloseTo((4 * 4 + 3 + 3) / 6);
    expect(r.passed).toBe(true);
    expect(r.gateReasons).toEqual([]);
    expect(r.ungroundedClaims).toBe(0);
    expect(r.needsReviewClaims).toBe(1);
    expect(r.deterministicPassed).toBe(true);
  });

  it("uses the exact thresholds: mean exactly 3.5 passes, a single 2 fails even with a high mean", () => {
    expect(GATE_MIN_OVERALL).toBe(3.5);
    expect(GATE_MIN_DIMENSION).toBe(3);
    const exact = computeEvalGate(judgeWith({ factual_grounding: 3, surgical_scope: 3, seo_aeo_value: 3 }), passingReport, []);
    expect(exact.overallScore).toBe(3.5);
    expect(exact.passed).toBe(true);

    const oneLow = computeEvalGate(judgeWith({ brand_voice_fidelity: 2 }, 5), passingReport, []);
    expect(oneLow.overallScore).toBeCloseTo(27 / 6);
    expect(oneLow.passed).toBe(false);
    expect(oneLow.gateReasons).toEqual(["brand_voice_fidelity scored 2 < 3"]);
  });

  it("lists every failed condition", () => {
    const r = computeEvalGate(judgeWith({ factual_grounding: 1, readability_structure: 2 }, 3), failingReport, [
      claim("ungrounded"),
      claim("ungrounded"),
      claim("verified"),
    ]);
    expect(r.passed).toBe(false);
    expect(r.deterministicPassed).toBe(false);
    expect(r.ungroundedClaims).toBe(2);
    expect(r.gateReasons).toEqual([
      "deterministic invariants failed: internal_links_preserved",
      "2 ungrounded claim(s)",
      "overall judge score 2.50 < 3.5",
      "factual_grounding scored 1 < 3",
      "readability_structure scored 2 < 3",
    ]);
  });

  it("fails on any judge reject verdict even with perfect scores, passing invariants and no ungrounded claims", () => {
    const j = judgeWith({}, 5);
    const withReject: JudgeOutput = {
      ...j,
      hunkVerdicts: [
        { hunkIndex: 0, verdict: "accept", reasonCode: null, note: "" },
        { hunkIndex: 1, verdict: "reject", reasonCode: "locked_cta_touched", note: "rewrote offer copy" },
        { hunkIndex: 2, verdict: "revise", reasonCode: "unverified_claim", note: "" },
        { hunkIndex: 3, verdict: "reject", reasonCode: "factual_error", note: "" },
      ],
    };
    const r = computeEvalGate(withReject, { ...passingReport, hunkPassed: [true, true, true, true] }, [claim("verified")]);
    expect(r.overallScore).toBe(5);
    expect(r.passed).toBe(false);
    expect(r.gateReasons).toEqual(["judge rejected 2 hunk(s): #1, #3"]);

    // "revise" alone does not fail the gate (decision 2 only bans reject verdicts).
    const reviseOnly: JudgeOutput = { ...j, hunkVerdicts: [{ hunkIndex: 0, verdict: "revise", reasonCode: "too_aggressive", note: "" }] };
    expect(computeEvalGate(reviseOnly, passingReport, []).passed).toBe(true);
  });

  it("fails on ungrounded claims alone even with perfect scores", () => {
    const r = computeEvalGate(judgeWith({}, 5), passingReport, [claim("ungrounded")]);
    expect(r.overallScore).toBe(5);
    expect(r.passed).toBe(false);
    expect(r.gateReasons).toEqual(["1 ungrounded claim(s)"]);
  });
});

describe("normalizeJudgeOutput", () => {
  it("orders scores by rubric dimension and drops out-of-range / duplicate verdicts", () => {
    const j = judgeWith({});
    const shuffled: JudgeOutput = {
      ...j,
      scores: [...j.scores].reverse(),
      hunkVerdicts: [
        { hunkIndex: 1, verdict: "revise", reasonCode: "too_aggressive", note: "" },
        { hunkIndex: 0, verdict: "accept", reasonCode: null, note: "" },
        { hunkIndex: 0, verdict: "reject", reasonCode: "factual_error", note: "dup" },
        { hunkIndex: 7, verdict: "reject", reasonCode: "factual_error", note: "out of range" },
      ],
    };
    const n = normalizeJudgeOutput(shuffled, 3);
    expect(n.judge.scores.map((s) => s.dimension)).toEqual([...RUBRIC_DIMENSIONS]);
    expect(n.judge.hunkVerdicts.map((v) => [v.hunkIndex, v.verdict])).toEqual([
      [0, "accept"],
      [1, "revise"],
    ]);
    expect(n.droppedVerdicts).toEqual([0, 7]);
    expect(n.missingVerdicts).toEqual([2]);
  });

  it("throws (never fills in scores) when a dimension is missing or duplicated", () => {
    const j = judgeWith({});
    const dup: JudgeOutput = { ...j, scores: [...j.scores.slice(0, 5), { ...j.scores[0]! }] };
    expect(() => normalizeJudgeOutput(dup, 1)).toThrow(JudgeOutputError);
    expect(() => normalizeJudgeOutput(dup, 1)).toThrow(/more than once/);
  });
});

describe("judgeRefresh", () => {
  it("calls the strong tier with purpose judge, sends evidence + claims + invariants, and gates the result", async () => {
    const ctx = memoryContext();
    const hunks = cannedDraft(ctx.site, ctx.factId).hunks;
    const llm = new MockProvider({ responses: { JudgeOutput: cannedJudge(hunks.length) } });
    const meta = { workspaceId: ctx.workspace.id, refreshRunId: ctx.run.id, runStepId: "step-1" };
    const res = await judgeRefresh(llm, ctx, hunks, { ...passingReport, hunkPassed: hunks.map(() => true) }, [claim("verified")], meta, {
      extraChecks: ["hunk 2 adds an internal link to https://x/y, which is not a crawled page"],
    });

    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0]!;
    expect(call.tier).toBe("strong");
    expect(call.purpose).toBe("judge");
    expect(call.meta).toMatchObject(meta);
    expect(call.system).toContain("factual_grounding");
    expect(call.system).toContain("5: Every new claim is verified");
    expect(call.prompt).toContain(hunks[0]!.proposedText);
    expect(call.prompt).toContain("<original_section_body>");
    expect(call.prompt).toContain("GSC Fixture Replay");
    expect(call.prompt).toContain("not a crawled page");
    expect(call.cachedContext).toContain(`[fact:${ctx.factId}]`);

    expect(res.eval.passed).toBe(true);
    expect(res.eval.overallScore).toBeCloseTo((4 * 5 + 5) / 6);
    expect(res.llm.model).toBe("mock");
  });
});
