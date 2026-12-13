import { describe, expect, it } from "vitest";
import {
  PRIORITY_WEIGHTS,
  aeoGapScore,
  aeoRelevance,
  buildIdf,
  computeStaleness,
  matchAeoPrompts,
  scoreCandidate,
  type RelevancePage,
} from "./score.js";

// Real maintouch.com blog titles/headings (Dec 2026 crawl sample).
const visibilityTools: RelevancePage = {
  path: "/blogs/track-ai-visibility-tools",
  title: "Top AI Visibility Tools Dec 2026",
  h1: "Best AI Visibility Tracking Tools in December 2026",
  headings: [
    "What Are AI Visibility Tracking Tools?",
    "Can AI visibility tracking tools tell you which competitors are getting cited instead of you?",
    "How many AI engines does a tracking tool need to cover to be useful?",
  ],
};
const aida: RelevancePage = {
  path: "/blogs/aida-framework-guide-for-marketers",
  title: "AIDA Marketing Model Guide December 2026",
  h1: "AIDA Marketing Model Guide",
  headings: ["What is the AIDA model?", "Attention", "Interest", "Desire", "Action"],
};
const aiOverviews: RelevancePage = {
  path: "/blogs/how-to-get-cited-in-ai-overviews",
  title: "How to Get Cited in AI Overviews",
  h1: "How to Get Cited in Google AI Overviews",
  headings: ["Why AI Overviews cite some pages and not others", "Structure answers for extraction"],
};
const sitemap: RelevancePage = {
  path: "/blogs/sitemap-seo-explained",
  title: "XML Sitemap SEO Guide December 2026 | Maintouch",
  h1: "XML Sitemap SEO Explained",
  headings: ["What is an XML sitemap?"],
};

const prompt = "What are the best tools to track our brand's visibility in AI answers from ChatGPT and Perplexity for a B2B SaaS company?";

describe("aeoRelevance", () => {
  it("ranks the page that answers the prompt above unrelated pages", () => {
    const r1 = aeoRelevance(prompt, visibilityTools);
    const r2 = aeoRelevance(prompt, aiOverviews);
    const r3 = aeoRelevance(prompt, aida);
    expect(r1).toBeGreaterThan(r2);
    expect(r2).toBeGreaterThanOrEqual(r3);
    expect(r1).toBeGreaterThan(0.3);
    expect(r3).toBeLessThan(0.15);
  });

  it("is in 0..1 and 0 for empty prompts", () => {
    expect(aeoRelevance("", visibilityTools)).toBe(0);
    const r = aeoRelevance("track AI visibility tools", visibilityTools);
    expect(r).toBeGreaterThan(0.7);
    expect(r).toBeLessThanOrEqual(1);
  });

  it("IDF down-weights words every title shares", () => {
    const corpus = [visibilityTools, aida, aiOverviews, sitemap];
    const idf = buildIdf(corpus);
    expect(idf("guide")).toBeLessThan(idf("perplexity"));
    const q = "How do I get cited in Google AI Overviews?";
    expect(aeoRelevance(q, aiOverviews, { idf })).toBeGreaterThan(aeoRelevance(q, visibilityTools, { idf }));
  });
});

describe("AEO gap", () => {
  const prompts = [
    { promptId: "p1", text: prompt, mentionRate: 0 },
    { promptId: "p2", text: "How do I get cited in Google AI Overviews as a SaaS company?", mentionRate: 1 },
    { promptId: "p3", text: "Explain the AIDA marketing model for landing pages", mentionRate: 0.5 },
  ];

  it("matches only relevant prompts, ordered by gap contribution relevance × (1 − mentionRate)", () => {
    const m = matchAeoPrompts(prompts, visibilityTools);
    expect(m[0]?.promptId).toBe("p1");
    expect(m.some((x) => x.promptId === "p3")).toBe(false); // AIDA prompt is below the relevance floor
    expect(aeoGapScore(m)).toBeCloseTo(m[0]!.relevance, 4); // p1 has mentionRate 0
    expect(matchAeoPrompts(prompts, aida).map((x) => x.promptId)).toEqual(["p3"]);
  });

  it("is zero when the brand is already mentioned in every run", () => {
    const m = matchAeoPrompts(prompts, aiOverviews);
    expect(m.some((x) => x.promptId === "p2")).toBe(true);
    const onlyP2 = m.filter((x) => x.promptId === "p2");
    expect(aeoGapScore(onlyP2)).toBe(0);
  });
});

describe("computeStaleness", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  it("grows with age since modification and caps at 1", () => {
    expect(computeStaleness({ title: "x", h1: "x", modifiedAt: "2026-12-01" }, now).score).toBeLessThan(0.02);
    expect(computeStaleness({ title: "x", h1: "x", modifiedAt: "2026-06-04" }, now).score).toBeCloseTo(183 / 365, 2);
    expect(computeStaleness({ title: "x", h1: "x", publishedAt: "2023-01-01" }, now).score).toBe(1);
  });
  it("adds a bump for an outdated year in the title/H1 but not for the current year", () => {
    const stale = computeStaleness({ title: "Best AEO Tools 2025", h1: "Best AEO Tools", modifiedAt: "2026-11-04" }, now);
    expect(stale.staleYear).toBe(2025);
    expect(stale.score).toBeCloseTo(30 / 365 + 0.4, 3);
    const current = computeStaleness({ title: "Top AI Visibility Tools Dec 2026", h1: "x", modifiedAt: "2026-11-04" }, now);
    expect(current.staleYear).toBeNull();
  });
  it("uses a moderate default when no date is known", () => {
    expect(computeStaleness({ title: "x", h1: "x" }, now)).toEqual({ score: 0, ageDays: null, staleYear: null });
  });
});

describe("scoreCandidate", () => {
  const gsc = { decay: 0.5, ctrDrop: 0.2, strikingScore: 0.4, strikingQueries: [{ query: "q", position: 11, impressions: 900 }] };
  const matches = [{ promptId: "p1", text: prompt, relevance: 0.6, mentionRate: 0.5 }];

  it("weights sum to 1 so total stays in 0..1", () => {
    const sum = Object.values(PRIORITY_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it("combines components with the documented weights", () => {
    const b = scoreCandidate({ gsc, aeoMatches: matches, staleness: 0.2 });
    expect(b.gscDecay).toBe(0.5); // max(decay, ctrDrop), not the sum
    expect(b.strikingDistance).toBe(0.4);
    expect(b.aeoGap).toBeCloseTo(0.3, 4);
    expect(b.total).toBeCloseTo(0.35 * 0.5 + 0.2 * 0.4 + 0.3 * 0.3 + 0.15 * 0.2, 4);
    expect(b.excluded).toBe(false);
    expect(scoreCandidate({ gsc: { ...gsc, decay: 0, ctrDrop: 0.5 }, aeoMatches: [], staleness: 0 }).declineMetric).toBe("adjusted_ctr");
    expect(b.matchedAeoPrompts).toHaveLength(1);
    expect(b.strikingQueries).toEqual(gsc.strikingQueries);
  });

  it("orders a decaying, AEO-gapped page above a healthy one", () => {
    const hot = scoreCandidate({ gsc, aeoMatches: matches, staleness: 0.1 });
    const cold = scoreCandidate({
      gsc: { decay: 0, ctrDrop: 0, strikingScore: 0.1, strikingQueries: [] },
      aeoMatches: [{ ...matches[0]!, mentionRate: 1 }],
      staleness: 0.1,
    });
    expect(hot.total).toBeGreaterThan(cold.total);
  });

  it("handles missing GSC data and marks exclusions", () => {
    const b = scoreCandidate({ gsc: null, aeoMatches: [], staleness: 0, exclusionReasons: ["locked_page"] });
    expect(b.total).toBe(0);
    expect(b.excluded).toBe(true);
    expect(b.exclusionReasons).toEqual(["locked_page"]);
  });
});
