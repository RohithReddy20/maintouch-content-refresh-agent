import { describe, expect, it } from "vitest";
import type { ClaimCounts, ControlResult, EvalSuiteResults, RoundDelta, RoundHeadline as Round, SuiteSummary } from "$lib/api";
import {
  baselineViolations,
  comparisonGrade,
  controlLabel,
  controlLines,
  controlTarget,
  deltaCell,
  failingItems,
  gateReason,
  gradeOf,
  groupControlsByCheck,
  judgeEstimate,
  label,
  latestRunWith,
  missedControls,
  noiseBand,
  passSummary,
  perPageRows,
  promptTag,
  roundMetricGroups,
  scoreChange,
  sharedRubric,
  suiteLines,
} from "./evals";

function round(index: number, over: Record<string, unknown> = {}): Round {
  const base = {
    round: `round-${index}`,
    index,
    generatedAt: null,
    promptVersion: `prompts.v${index}`,
    rubricVersion: "rubric.v1",
    runIds: [],
    runs: { total: 5, evalPassed: 2, autoApprovable: 2 },
    hunks: { total: 24, perRunMean: 4.8, byChangeType: {} },
    invariants: {
      hunkPassRate: { passed: 24, total: 24, rate: 1 },
      byCheck: {},
      runPassRate: { passed: 5, total: 5, rate: 1 },
      diffRatioMax: 0.0758,
    },
    claims: { total: 46, verified: 37, needs_review: 8, ungrounded: 1, downgrades: 2 },
    judge: { accept: 11, revise: 12, reject: 1, reasonCodes: {}, topFailureModes: [] },
    meanScore: 3.5667,
    perDimensionMean: {},
    pages: { passed: 2, total: 5 },
    perPage: [
      { url: "https://x.com/a", overallScore: 4, passed: true, gateReasons: [] },
      { url: "https://x.com/b", overallScore: 3.33, passed: false, gateReasons: ["overall judge score 3.33 < 3.5"] },
    ],
    cost: { refreshUsd: 7.19, perPageUsd: 1.438, byPurpose: { judge: 3.24 } },
    negativeControls: { attempts: 65, detected: 65, rate: 1, baselineRealViolations: 2 },
  };
  return { ...base, ...over } as unknown as Round;
}

const r1 = round(1);
const r2 = round(2, {
  hunks: { total: 19, perRunMean: 3.8, byChangeType: {} },
  invariants: {
    hunkPassRate: { passed: 18, total: 19, rate: 18 / 19 },
    byCheck: {},
    runPassRate: { passed: 4, total: 5, rate: 0.8 },
    diffRatioMax: 0.0889,
  },
  claims: { total: 38, verified: 30, needs_review: 5, ungrounded: 3, downgrades: 0 },
  meanScore: 3.6,
  perPage: [
    { url: "https://x.com/c", overallScore: 4.17, passed: true, gateReasons: [] },
    { url: "https://x.com/a", overallScore: 3.17, passed: false, gateReasons: ["overall judge score 3.17 < 3.5"] },
  ],
  cost: { refreshUsd: 6.93, perPageUsd: 1.386, byPurpose: { judge: 2.93 } },
});
const d = {
  from: "round-1",
  to: "round-2",
  hunks: -5,
  hunkPassRate: 18 / 19 - 1,
  claims: { verified: -7, needs_review: -3, ungrounded: 2 },
  judge: { accept: -1, revise: -4, reject: 0 },
  meanScore: 0.0333,
  pagesPassed: 0,
  refreshCostUsd: -0.2617,
  negativeControlRate: 0,
  perPage: [{ url: "https://x.com/a", from: 4, to: 3.17, delta: -0.83 }],
} as unknown as RoundDelta;

describe("label", () => {
  it("sentence-cases ids and keeps acronyms", () => {
    expect(label("url_canonical_unchanged")).toBe("URL canonical unchanged");
    expect(label("seo_aeo_value")).toBe("SEO AEO value");
    expect(label("nonexistent_fact_id")).toBe("Nonexistent fact ID");
    expect(label("h1_injection")).toBe("H1 injection");
    expect(label("factual_error")).toBe("Factual error");
    expect(label(null)).toBe("");
  });
});

describe("deltaCell", () => {
  it("formats each kind with a real minus sign", () => {
    expect(deltaCell(-5, "none", "int").text).toBe("−5");
    expect(deltaCell(0.0333, "none", "score").text).toBe("+0.03");
    expect(deltaCell(-0.0526, "higher", "pts").text).toBe("−5.3 pts");
    expect(deltaCell(-0.2617, "lower", "usd").text).toBe("−$0.26");
  });

  it("colours only unambiguous directions", () => {
    expect(deltaCell(-0.0526, "higher", "pts")).toMatchObject({ tone: "bad", verdict: "worse" });
    expect(deltaCell(-0.2617, "lower", "usd")).toMatchObject({ tone: "ok", verdict: "better" });
    expect(deltaCell(2, "lower", "int")).toMatchObject({ tone: "bad", verdict: "worse" });
    expect(deltaCell(0.8, "none", "score")).toMatchObject({ tone: "neutral", verdict: null });
  });

  it("zero (after rounding) and missing values are neutral", () => {
    expect(deltaCell(0, "higher", "int")).toEqual({ text: "0", tone: "neutral", verdict: null });
    expect(deltaCell(0.0001, "higher", "score")).toEqual({ text: "0", tone: "neutral", verdict: null });
    expect(deltaCell(null, "higher", "int")).toEqual({ text: "—", tone: "neutral", verdict: null });
  });
});

describe("round comparison", () => {
  it("builds metric rows from headline values and API deltas", () => {
    const groups = roundMetricGroups([r1, r2], d);
    const rows = new Map(groups.flatMap((g) => g.rows).map((r) => [r.key, r]));
    expect(rows.get("pages")).toMatchObject({ values: ["2 of 5", "2 of 5"], delta: { text: "0", tone: "neutral" }, grade: "tie" });
    expect(rows.get("score")).toMatchObject({ values: ["3.57 of 5", "3.60 of 5"], delta: { text: "+0.03", tone: "neutral" }, grade: "noise" });
    expect(rows.get("hunkPass")).toMatchObject({ values: ["24 of 24", "18 of 19"], delta: { text: "−5.3 pts", tone: "bad" }, grade: "regression" });
    // not in the API delta: computed from the two headlines
    expect(rows.get("runPass")?.delta).toMatchObject({ text: "−20.0 pts", tone: "bad" });
    expect(rows.get("ungrounded")).toMatchObject({ values: ["1", "3"], delta: { text: "+2", tone: "bad" } });
    expect(rows.get("verified")).toMatchObject({ delta: { text: "−7", tone: "neutral" }, grade: null });
    expect(rows.get("cost")).toMatchObject({ values: ["$7.19", "$6.93"], delta: { text: "−$0.26", tone: "ok" }, grade: "improvement" });
    expect(rows.get("nc")?.values).toEqual(["65 of 65", "65 of 65"]);
  });

  it("has no change column with a single round", () => {
    const rows = roundMetricGroups([r1], null).flatMap((g) => g.rows);
    expect(rows.every((r) => r.delta === null && r.values.length === 1)).toBe(true);
  });

  it("orders pages by the latest round and attaches claims and deltas", () => {
    const claims: ClaimCounts = { verified: 7, needs_review: 2, ungrounded: 0 };
    const rows = perPageRows([r1, r2], d, [new Map([["https://x.com/a", claims]]), new Map()]);
    expect(rows.map((r) => r.path)).toEqual(["/c", "/a", "/b"]);
    const a = rows[1]!;
    expect(a.delta).toBe(-0.83);
    expect(a.rounds[0]).toMatchObject({ score: 4, passed: true, claims });
    expect(a.rounds[1]).toMatchObject({ score: 3.17, passed: false, claims: null });
    expect(rows[0]!.rounds[0]).toBeNull();
  });

  it("grades each change in words, and the comparison as a whole", () => {
    expect(gradeOf(-0.2617, "lower", "usd")).toBe("improvement");
    expect(gradeOf(2, "lower", "int")).toBe("regression");
    expect(gradeOf(0.0001, "higher", "score")).toBe("tie");
    expect(gradeOf(-5, "none", "int")).toBeNull();
    expect(gradeOf(0.3, "higher", "score", 0.83)).toBe("noise");
    expect(gradeOf(0.9, "higher", "score", 0.83)).toBe("improvement");
    expect(noiseBand(d)).toBeCloseTo(0.83);
    expect(noiseBand(null)).toBeNull();
    // a score change only gets a colour once it clears the noise band
    expect(scoreChange(0.0333, 0.83)).toMatchObject({ grade: "noise", delta: { tone: "neutral" } });
    expect(scoreChange(-0.9, 0.83)).toMatchObject({ grade: "regression", delta: { tone: "bad" } });
    expect(scoreChange(0.5, null)).toMatchObject({ grade: null, delta: { tone: "neutral" } });

    const g = comparisonGrade(roundMetricGroups([r1, r2], d).flatMap((x) => x.rows));
    expect(g).toEqual({ overall: "tradeoff", counts: { improvement: 2, regression: 3, tie: 3, noise: 1 } });
    expect(comparisonGrade([{ grade: "tie" }, { grade: "noise" }, { grade: null }])?.overall).toBe("tie");
    expect(comparisonGrade([{ grade: "regression" }, { grade: "tie" }])?.overall).toBe("regression");
    expect(comparisonGrade([{ grade: null }])).toBeNull();
  });

  it("makes gate reasons readable", () => {
    expect(gateReason("seo_aeo_value scored 2 < 3")).toBe("SEO AEO value scored 2 < 3");
    expect(gateReason("deterministic invariants failed: locked_content_untouched")).toBe("Deterministic invariants failed: locked content untouched");
    expect(gateReason("1 ungrounded claim(s)")).toBe("1 ungrounded claim");
    expect(gateReason("3 ungrounded claim(s)")).toBe("3 ungrounded claims");
    expect(gateReason("overall judge score 3.17 < 3.5")).toBe("Overall judge score 3.17 < 3.5");
  });

  it("shortens a prompt version to its tag", () => {
    expect(promptTag("refresh-prompts@2026-12-04.v2")).toBe("v2");
    expect(promptTag("custom")).toBe("custom");
  });

  it("reports a shared rubric only when every round used it", () => {
    expect(sharedRubric([r1, r2])).toBe("rubric.v1");
    expect(sharedRubric([r1, round(3, { rubricVersion: "rubric.v2" })])).toBeNull();
  });
});

describe("negative controls", () => {
  const controls = [
    { control: "baseline_unmodified", gate: "structure_and_anchor_match", target: "/a#all", detected: true, evidence: "hunk 0 modifies locked offer content" },
    { control: "baseline_unmodified", gate: "structure_and_anchor_match", target: "/b#all", detected: false, evidence: "all 6 invariants pass" },
    { control: "nonexistent_fact_id", gate: "claim_gate", target: "/a#0", detected: true, evidence: "" },
    { control: "drop_internal_link", gate: "internal_links_preserved", target: "/a#1", detected: true, evidence: "" },
    { control: "drop_internal_link", gate: "internal_links_preserved", target: "/b#1", detected: false, evidence: "kept" },
    { control: "full_page_rewrite", gate: "diff_budget", target: "/a#all", detected: true, evidence: "" },
  ] as ControlResult[];

  it("groups by check in gate order, excluding the baseline", () => {
    const groups = groupControlsByCheck(controls);
    expect(groups.map((g) => [g.gate, g.detected, g.attempts])).toEqual([
      ["internal_links_preserved", 1, 2],
      ["diff_budget", 1, 1],
      ["claim_gate", 1, 1],
    ]);
    expect(groups[0]!.controls).toEqual([{ control: "drop_internal_link", attempts: 2, detected: 1 }]);
  });

  it("separates real baseline violations from missed corruptions", () => {
    expect(baselineViolations(controls).map((c) => c.target)).toEqual(["/a#all"]);
    expect(missedControls(controls).map((c) => c.target)).toEqual(["/b#1"]);
  });

  it("lists each corruption as held or leaked, leaks first, with what it did", () => {
    const lines = controlLines(controls);
    expect(lines.map((l) => [l.control, l.held, `${l.detected} of ${l.attempts}`])).toEqual([
      ["drop_internal_link", false, "1 of 2"],
      ["full_page_rewrite", true, "1 of 1"],
      ["nonexistent_fact_id", true, "1 of 1"],
    ]);
    expect(lines[0]!.gate).toBe("internal_links_preserved");
    expect(lines[0]!.misses.map((m) => m.target)).toEqual(["/b#1"]);
    expect(controlLabel("drop_internal_link")).toBe("Removed an internal link");
    expect(controlLabel("something_new")).toBe("Something new");
  });

  it("names the target of a control", () => {
    expect(controlTarget("/blogs/x#all")).toBe("/blogs/x");
    expect(controlTarget("/blogs/x#3")).toBe("/blogs/x, edit 3");
    expect(controlTarget("/blogs/x")).toBe("/blogs/x");
  });
});

describe("suite runs", () => {
  const summary: Record<string, SuiteSummary> = {
    invariants: { passed: true, runs: 5, hunks: 19, hunksPassing: 15, approvedViolations: 0, changedSinceDraft: 4, errors: 0 },
    negative_controls: { passed: true, attempts: 65, detected: 65, rate: 1, baselineRealViolations: 2, missed: [] },
    regressions: { passed: false, cases: 3, caught_deterministically: 1, needs_judge: 1, not_caught: 1, errors: 0, acceptedRuleMisses: 1 },
    golden: { passed: true, cases: 10, meetingExpectation: 4, tightened: 2, loosened: 0, errors: 0 },
    judge: { passed: true, skipped: "no LLM provider supplied" },
  };

  it("summarises each suite in runner order with its key counts", () => {
    const lines = suiteLines(summary);
    expect(lines.map((l) => [l.suite, l.state])).toEqual([
      ["invariants", "passed"],
      ["negative_controls", "passed"],
      ["regressions", "failed"],
      ["golden", "passed"],
      ["judge", "skipped"],
    ]);
    expect(lines[0]!.facts).toEqual([
      { value: "15 of 19", label: "edits pass" },
      { value: "5", label: "runs checked" },
      { value: "4", label: "changed since drafting", tone: "warn" },
    ]);
    expect(lines[2]!.facts.map((f) => f.label)).toContain("accepted rules not enforced");
    expect(lines[4]!.note).toBe("no LLM provider supplied");
  });

  it("writes a one-line pass summary", () => {
    const lines = suiteLines(summary);
    expect(passSummary(lines)).toBe("3 of 4 suites passed, 1 failed, 1 skipped");
    expect(passSummary(suiteLines({ golden: summary.golden! }))).toBe("The suite passed");
    expect(passSummary(suiteLines({ golden: summary.golden!, invariants: summary.invariants! }))).toBe("All 2 suites passed");
    expect(passSummary([])).toBe("No suites ran");
    expect(passSummary(suiteLines({ golden: { passed: true, cases: 0 }, invariants: { passed: true, hunks: 0 } })))
      .toBe("No cases evaluated, 2 skipped");
    expect(suiteLines({ invariants: { passed: false, hunks: 0, errors: 1 } })[0]!.state).toBe("failed");
  });

  it("expands the cases that made a suite fail", () => {
    const results = {
      invariants: [
        { runId: "r1", pageUrl: "https://x.com/a", passed: true, hunks: [] },
        {
          runId: "r2",
          pageUrl: "https://x.com/b",
          passed: false,
          hunks: [
            { ordinal: 2, reviewStatus: "approved", passed: false, failedChecks: ["banned_claims"] },
            { ordinal: 3, reviewStatus: "pending", passed: false, failedChecks: ["diff_budget"] },
          ],
        },
      ],
      regressions: [
        { caseId: "c1", name: "ok", status: "caught_deterministically", detail: "" },
        { caseId: "c2", name: "missed", status: "not_caught", detail: "current profile v3 does not catch it" },
      ],
      golden: [{ caseId: "g1", name: "golden:/a", pageUrl: "https://x.com/a", runId: "r1", status: "ok", change: "loosened", detail: "meets expectation" }],
    } as unknown as EvalSuiteResults;
    expect(failingItems("invariants", results)).toEqual([
      { key: "r2", title: "/b", detail: "Edit 2 (approved): Banned claims", runId: "r2" },
    ]);
    expect(failingItems("regressions", results).map((f) => f.title)).toEqual(["missed"]);
    expect(failingItems("golden", results)[0]).toMatchObject({ title: "/a", runId: "r1" });
    expect(failingItems("golden", results)[0]!.detail).toMatch(/^Verdict loosened/);
    expect(failingItems("judge", results)).toEqual([]);
  });

  it("finds the newest run that included a suite", () => {
    const items = [
      { id: "new", suites: ["invariants" as const] },
      { id: "mid", suites: ["regressions" as const, "golden" as const] },
      { id: "old", suites: ["golden" as const] },
    ];
    expect(latestRunWith(items, "golden")).toBe("mid");
    expect(latestRunWith(items, "judge")).toBeNull();
  });
});

describe("judgeEstimate", () => {
  it("prefers this workspace's ledger and bounds calls by uncaught cases", () => {
    const e = judgeEstimate({ ledger: { calls: 10, costUsd: 6.17 }, rounds: [r1, r2], regressionCases: 5, caughtDeterministically: 2 });
    expect(e.basis).toEqual({ source: "ledger", calls: 10, totalUsd: 6.17 });
    expect(e.perCallUsd).toBeCloseTo(0.617);
    expect(e.maxCalls).toBe(3);
    expect(e.maxUsd).toBeCloseTo(1.851);
  });

  it("falls back to the rounds' judge spend per page", () => {
    const e = judgeEstimate({ ledger: { calls: 0, costUsd: 0 }, rounds: [r1, r2], regressionCases: 1, caughtDeterministically: null });
    expect(e.basis).toMatchObject({ source: "rounds", calls: 10 });
    expect(e.perCallUsd).toBeCloseTo(0.617);
    expect(e.maxCalls).toBe(1);
  });

  it("has no estimate without any past judge spend", () => {
    expect(judgeEstimate({ ledger: null, rounds: [], regressionCases: 2, caughtDeterministically: null })).toEqual({
      basis: null,
      perCallUsd: null,
      maxCalls: 2,
      maxUsd: null,
    });
  });
});
