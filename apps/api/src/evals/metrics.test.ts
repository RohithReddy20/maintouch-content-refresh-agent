import { describe, expect, it } from "vitest";
import type { InvariantReport } from "@maintouch/shared";
import { invariantRates, rate, stats } from "./metrics.js";

describe("stats", () => {
  it("computes n/mean/min/max and nearest-rank percentiles, ignoring non-finite values", () => {
    expect(stats([5, 1, 3, Number.NaN, 2, 4])).toEqual({ n: 5, mean: 3, min: 1, max: 5, p50: 3, p95: 5 });
    expect(stats([])).toEqual({ n: 0, mean: null, min: null, max: null, p50: null, p95: null });
  });
});

describe("rate", () => {
  it("returns null for an empty denominator", () => {
    expect(rate(0, 0)).toEqual({ passed: 0, total: 0, rate: null });
    expect(rate(3, 4).rate).toBe(0.75);
  });
});

describe("invariantRates", () => {
  const ok = (id: InvariantReport["checks"][number]["id"]) => ({ id, passed: true, details: "", offendingHunks: [] });
  const r1: InvariantReport = {
    passed: false,
    checks: [
      { id: "structure_and_anchor_match", passed: false, details: "", offendingHunks: [1, 1, 2] },
      { id: "internal_links_preserved", passed: false, details: "", offendingHunks: [2] },
      ok("url_canonical_unchanged"),
      ok("locked_content_untouched"),
      ok("diff_budget"),
      ok("banned_claims"),
    ],
    diffRatio: 0.2,
    hunkPassed: [true, false, false, true],
  };
  const r2: InvariantReport = {
    passed: true,
    checks: [
      ok("structure_and_anchor_match"),
      ok("internal_links_preserved"),
      ok("url_canonical_unchanged"),
      ok("locked_content_untouched"),
      ok("diff_budget"),
      ok("banned_claims"),
    ],
    diffRatio: 0.1,
    hunkPassed: [true, true],
  };

  it("counts distinct offending hunks per check (hunk level) and passing reports (run level)", () => {
    const { hunk, run } = invariantRates([r1, r2]);
    expect(hunk.structure_and_anchor_match).toEqual({ passed: 4, total: 6, rate: 4 / 6 });
    expect(hunk.internal_links_preserved).toEqual({ passed: 5, total: 6, rate: 5 / 6 });
    expect(hunk.diff_budget.rate).toBe(1);
    expect(hunk.all).toEqual({ passed: 4, total: 6, rate: 4 / 6 });
    expect(run.structure_and_anchor_match).toEqual({ passed: 1, total: 2, rate: 0.5 });
    expect(run.banned_claims.rate).toBe(1);
    expect(run.all).toEqual({ passed: 1, total: 2, rate: 0.5 });
  });
});
