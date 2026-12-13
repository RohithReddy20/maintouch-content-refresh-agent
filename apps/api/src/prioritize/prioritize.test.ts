import { describe, expect, it } from "vitest";
import type { PriorityBreakdown } from "@maintouch/shared";
import { ACTIVE_RUN_STATES, isEditorialDetail, selectCandidates, type Ranked } from "./prioritize.js";

function ranked(url: string, score: number, exclusionReasons: string[] = []): Ranked {
  const breakdown: PriorityBreakdown = {
    gscDecay: score,
    strikingDistance: 0,
    aeoGap: 0,
    staleness: 0,
    total: score,
    matchedAeoPrompts: [],
    strikingQueries: [],
    excluded: exclusionReasons.length > 0,
    exclusionReasons,
  };
  return { pageId: url, url, title: url, score, breakdown };
}

const A = "https://maintouch.com/blogs/peec-ai-alternatives";
const B = "https://maintouch.com/blogs/maintouch-vs-peec";
const C = "https://maintouch.com/blogs/profound-alternatives";
const D = "https://maintouch.com/blogs/geo-vs-seo-difference-why-it-matters";
const E = "https://maintouch.com/blogs/aeo-vs-seo-guide";
const F = "https://maintouch.com/blogs/sitemap-seo-explained";

describe("editorial refresh candidates", () => {
  it("includes articles, guides, and research reports, excluding core and collection pages", () => {
    expect(isEditorialDetail({ pageType: "blog", path: "/how-to-brew" })).toBe(true);
    expect(isEditorialDetail({ pageType: "resource", path: "/docs/setup" })).toBe(true);
    expect(isEditorialDetail({ pageType: "other", path: "/guides/old-import" })).toBe(true);
    expect(isEditorialDetail({ pageType: "other", path: "/products/roaster" })).toBe(false);
    expect(isEditorialDetail({ pageType: "research", path: "/research/roasting" })).toBe(true);
    for (const path of ["/research", "/research/", "/docs/index.html", "/blog/category/coffee", "/articles/page/2"]) {
      expect(isEditorialDetail({ pageType: "research", path })).toBe(false);
    }
    expect(isEditorialDetail({ pageType: "platform", path: "/products/roaster" })).toBe(false);
    expect(isEditorialDetail({ pageType: "legal", path: "/legal/terms" })).toBe(false);
  });
});

describe("selectCandidates", () => {
  it("never selects two pages from the same cannibalization cluster and records why", () => {
    const input = [ranked(A, 0.9), ranked(B, 0.85), ranked(C, 0.8, ["locked_page"]), ranked(D, 0.7), ranked(E, 0.65), ranked(F, 0.6)];
    const clusters = [
      { urls: [A, B] },
      { urls: [D, E] },
    ];
    const { selected, ranked: out } = selectCandidates(input, clusters, 3);
    expect(selected.map((r) => r.url)).toEqual([A, D, F]);
    const b = out.find((r) => r.url === B)!;
    expect(b.breakdown.excluded).toBe(true);
    expect(b.breakdown.exclusionReasons).toEqual([`cannibalization_cluster_with:${A}`]);
    expect(out.find((r) => r.url === E)!.breakdown.exclusionReasons).toEqual([`cannibalization_cluster_with:${D}`]);
    // pre-existing exclusions are preserved, order of the ranked list is unchanged
    expect(out.find((r) => r.url === C)!.breakdown.exclusionReasons).toEqual(["locked_page"]);
    expect(out.map((r) => r.url)).toEqual(input.map((r) => r.url));
    // inputs are not mutated
    expect(input[1]!.breakdown.excluded).toBe(false);
  });

  it("stops at the limit and leaves later cluster-mates unannotated", () => {
    const { selected, ranked: out } = selectCandidates([ranked(A, 0.9), ranked(D, 0.8), ranked(B, 0.7)], [{ urls: [A, B] }], 2);
    expect(selected.map((r) => r.url)).toEqual([A, D]);
    expect(out.find((r) => r.url === B)!.breakdown.excluded).toBe(false);
  });

  it("returns fewer than the limit when not enough pages are eligible", () => {
    const { selected } = selectCandidates([ranked(A, 0.9), ranked(B, 0.8)], [{ urls: [A, B] }], 5);
    expect(selected.map((r) => r.url)).toEqual([A]);
  });

  it("treats a page in several clusters as conflicting with any of them", () => {
    const { selected } = selectCandidates([ranked(A, 0.9), ranked(C, 0.8), ranked(B, 0.7)], [{ urls: [A, B] }, { urls: [B, C] }], 3);
    expect(selected.map((r) => r.url)).toEqual([A, C]);
  });
});

describe("run lock states", () => {
  it("covers every non-terminal state", () => {
    expect(ACTIVE_RUN_STATES).toEqual([
      "queued",
      "crawling",
      "prioritizing",
      "drafting",
      "verifying_claims",
      "evaluating",
      "awaiting_approval",
      "publishing",
    ]);
  });

  it("holds a cluster while one of its pages has an in-flight run (across ticks, not just within a batch)", () => {
    const { selected, ranked: out } = selectCandidates([ranked(B, 0.9), ranked(D, 0.8)], [{ urls: [A, B] }], 5, { inFlightUrls: [A] });
    expect(selected.map((r) => r.url)).toEqual([D]);
    const b = out.find((r) => r.url === B)!;
    expect(b.breakdown.excluded).toBe(true);
    expect(b.breakdown.exclusionReasons).toContain(`cannibalization_cluster_in_flight:${A}`);
  });
});

it("keeps age-only and zero-score pages available manually without filling an automatic batch", () => {
  const old = ranked("old", 0.15);
  old.breakdown.staleness = 1;
  old.breakdown.gscDecay = 0;
  const input = [old, ranked("fresh", 0)];
  const auto = selectCandidates(input, [], 3);
  expect(auto.selected).toEqual([]);
  expect(auto.ranked.every((r) => r.breakdown.exclusionReasons.includes("insufficient_evidence"))).toBe(true);
  expect(selectCandidates(input, [], 0).ranked.every((r) => !r.breakdown.excluded)).toBe(true);
});
