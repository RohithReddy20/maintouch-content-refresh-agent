import { describe, expect, it } from "vitest";
import { change, countByStatus, parseExclusion, rowStatus, runIdOf, scoreParts, shortDay, strongestPart, windowLabel } from "./priority";

describe("exclusion reasons", () => {
  it("run lock carries the state and run id", () => {
    expect(parseExclusion("active_run:awaiting_approval:cb782851-7bab-4aec-9739-b778431717ba")).toEqual({
      kind: "run_lock",
      label: "Run in flight",
      detail: "(awaiting approval)",
      runId: "cb782851-7bab-4aec-9739-b778431717ba",
    });
  });

  it("cluster reasons keep the full URL after the first colon", () => {
    const p = parseExclusion("cannibalization_cluster_in_flight:https://maintouch.com/blogs/how-to-do-seo-yourself");
    expect(p.kind).toBe("cluster_in_flight");
    expect(p.detail).toBe("with /blogs/how-to-do-seo-yourself");
    expect(parseExclusion("cannibalization_cluster_with:https://maintouch.com/blogs/a").detail).toBe("/blogs/a");
  });

  it("cooldown, locks and unknown codes", () => {
    expect(parseExclusion("cooldown_until:2026-12-30")).toMatchObject({ kind: "cooldown", detail: "until 2026-12-30" });
    expect(parseExclusion("locked_page")).toMatchObject({ kind: "locked", label: "Locked page", detail: null });
    expect(parseExclusion("locked_page:legal review")).toMatchObject({ detail: "(legal review)" });
    expect(parseExclusion("locked_path:/pricing")).toMatchObject({ label: "Locked path", detail: "/pricing" });
    expect(parseExclusion("budget_exhausted")).toMatchObject({ kind: "other", label: "Budget exhausted", detail: null });
  });

  it("finds the run that holds a page", () => {
    expect(runIdOf(["cooldown_until:2026-12-30", "active_run:drafting:r-1"])).toBe("r-1");
    expect(runIdOf(["cannibalization_cluster_in_flight:https://x.test/a"])).toBeNull();
  });
});

describe("row status", () => {
  const selected = new Set(["a"]);
  const items = [
    { pageId: "a", breakdown: { excluded: false } },
    { pageId: "b", breakdown: { excluded: true } },
    { pageId: "c", breakdown: { excluded: false } },
  ];
  it("selected beats eligible; excluded flagged by the guards", () => {
    expect(items.map((i) => rowStatus(i, selected))).toEqual(["selected", "excluded", "eligible"]);
    expect(countByStatus(items, selected)).toEqual({ selected: 1, excluded: 1, eligible: 1 });
  });
});

describe("score breakdown", () => {
  const b = { gscDecay: 0.3941, strikingDistance: 0.3989, aeoGap: 0.2476, staleness: 0.0082 };
  it("lists the four components in a fixed order, clamped to 0..1", () => {
    expect(scoreParts(b).map((p) => [p.key, p.value])).toEqual([
      ["gscDecay", 0.3941],
      ["strikingDistance", 0.3989],
      ["aeoGap", 0.2476],
      ["staleness", 0.0082],
    ]);
    expect(scoreParts({ ...b, gscDecay: 1.4, staleness: Number.NaN }).map((p) => p.value)).toEqual([1, 0.3989, 0.2476, 0]);
  });

  it("names the strongest component", () => {
    expect(strongestPart(b)?.label).toBe("Striking distance");
    expect(strongestPart({ gscDecay: 0, strikingDistance: 0, aeoGap: 0, staleness: 0 })).toBeNull();
  });
});

describe("trend", () => {
  it("relative change needs a baseline", () => {
    expect(change(473, 289)).toBeCloseTo(-0.389, 3);
    expect(change(0, 10)).toBeNull();
  });

  it("window labels are timezone-stable", () => {
    expect(shortDay("2026-08-10")).toBe("Aug 10");
    expect(windowLabel({ from: "2026-08-10", to: "2026-08-31" })).toBe("Aug 10 to Aug 31");
    expect(windowLabel({ from: "2026-11-23", to: "2026-11-23" })).toBe("Nov 23");
  });
});
