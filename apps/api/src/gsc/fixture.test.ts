import { describe, expect, it } from "vitest";
import {
  GSC_ARCHETYPES,
  createRng,
  deriveFixtureQueries,
  generatePageFixture,
  slugPhrase,
  toQueryPhrase,
  weekStarts,
  type FixturePageInput,
  type GscArchetype,
} from "./fixture.js";
import { computeGscSignals } from "./metrics.js";

// Real title / headings of https://maintouch.com/blogs/track-ai-visibility-tools (crawled Dec 2026).
const trackPage: FixturePageInput = {
  url: "https://maintouch.com/blogs/track-ai-visibility-tools",
  path: "/blogs/track-ai-visibility-tools",
  title: "Top AI Visibility Tools Dec 2026",
  h1: "Best AI Visibility Tracking Tools in December 2026",
  headings: [
    "What Are AI Visibility Tracking Tools?",
    "How We Ranked AI Visibility Tracking Tools",
    "Best Overall AI Visibility Tracking Tool: Maintouch",
    "Tracking and Execution",
    "Loamly",
    "Scrunch",
    "Feature Comparison Table of AI Visibility Tracking Tools",
    "Final thoughts on Tracking AI Visibility",
    "FAQ",
    "What's the difference between a brand mention and a linked citation in AI answers?",
    "How many AI engines does a tracking tool need to cover to be useful?",
    "Does connecting Google Search Console improve AI visibility tracking results?",
  ],
  publishedAt: "2026-02-23",
};

const END = new Date("2026-12-04T12:00:00Z");
const OPTS = { seed: "test-seed", weeks: 16, endDate: END, excludeTerms: ["maintouch"] };

function sourceWords(p: FixturePageInput): Set<string> {
  const text = [p.title, p.h1, p.path.replace(/[-/]/g, " "), ...p.headings].join(" ").toLowerCase();
  return new Set(text.split(/[^a-z0-9.'+&-]+/).filter(Boolean));
}

function pageWithUrl(i: number, publishedAt: string | null = "2025-06-01"): FixturePageInput {
  return { ...trackPage, url: `https://maintouch.com/blogs/post-${i}`, path: `/blogs/post-${i}`, publishedAt };
}

describe("query derivation", () => {
  it("turns real titles into search-like phrases", () => {
    expect(toQueryPhrase("XML Sitemap SEO Guide December 2026 | Maintouch")).toBe("xml sitemap seo guide");
    expect(toQueryPhrase("GEO vs SEO: Why It Matters December 2026")).toBe("geo vs seo");
    expect(toQueryPhrase("6 LLM Optimization Tools Ranked for AI Visibility, 2026")).toBe("llm optimization tools ranked for ai visibility");
    expect(toQueryPhrase("Meta Keywords for SEO: Avoid Them (December 2026)")).toBe("meta keywords for seo");
    expect(slugPhrase("/blogs/track-ai-visibility-tools")).toBe("track ai visibility tools");
  });

  it("only uses words that occur in the page's own title / H1 / slug / headings", () => {
    const words = sourceWords(trackPage);
    const queries = deriveFixtureQueries(trackPage, createRng("x"), ["maintouch"]);
    expect(queries.length).toBeGreaterThanOrEqual(3);
    for (const q of queries) for (const w of q.split(" ")) expect(words.has(w), `${w} in "${q}"`).toBe(true);
  });

  it("puts the slug head term first, skips boilerplate headings and orders branded queries last", () => {
    const queries = deriveFixtureQueries(trackPage, createRng("x"), ["maintouch"]);
    expect(queries[0]).toBe("track ai visibility tools");
    expect(queries).not.toContain("faq");
    expect(queries.some((q) => q.startsWith("final thoughts"))).toBe(false);
    expect(queries).not.toContain("loamly"); // single proper noun, not a query
    const firstBranded = queries.findIndex((q) => q.includes("maintouch"));
    if (firstBranded !== -1) expect(queries.slice(firstBranded).every((q) => q.includes("maintouch"))).toBe(true);
  });
});

describe("generatePageFixture", () => {
  it("is deterministic for the same seed and differs for another seed", () => {
    const a = generatePageFixture(trackPage, OPTS);
    const b = generatePageFixture(trackPage, OPTS);
    expect(a).toEqual(b);
    const c = generatePageFixture(trackPage, { ...OPTS, seed: "other-seed" });
    expect(c.rows).not.toEqual(a.rows);
  });

  it("produces weekly Monday rows ending at the last complete week, 3–6 queries per page", () => {
    const grid = weekStarts(END, 16);
    expect(grid).toHaveLength(16);
    expect(grid.at(-1)).toBe("2026-11-23");
    for (const d of grid) expect(new Date(`${d}T00:00:00Z`).getUTCDay()).toBe(1);
    const fx = generatePageFixture(trackPage, OPTS);
    expect(fx.queries.length).toBeGreaterThanOrEqual(3);
    expect(fx.queries.length).toBeLessThanOrEqual(6);
    expect(fx.rows).toHaveLength(fx.queries.length * 16);
  });

  it("keeps magnitudes realistic and CTR consistent with clicks/impressions", () => {
    for (let i = 0; i < 40; i++) {
      for (const r of generatePageFixture(pageWithUrl(i), OPTS).rows) {
        expect(r.impressions).toBeGreaterThanOrEqual(1);
        expect(r.impressions).toBeLessThan(6000);
        expect(r.clicks).toBeLessThanOrEqual(r.impressions);
        expect(r.position).toBeGreaterThanOrEqual(1);
        expect(r.position).toBeLessThanOrEqual(60);
        expect(r.ctr).toBeCloseTo(r.clicks / r.impressions, 4);
      }
    }
  });

  it("assigns every archetype across a site's worth of URLs", () => {
    const counts = new Map<GscArchetype, number>();
    for (let i = 0; i < 100; i++) {
      const a = generatePageFixture(pageWithUrl(i), OPTS).archetype;
      counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    for (const a of GSC_ARCHETYPES) expect(counts.get(a) ?? 0, a).toBeGreaterThan(3);
  });

  it("clips history to the publish date and treats young posts as growing", () => {
    const fx = generatePageFixture({ ...trackPage, publishedAt: "2026-10-20T09:00:00Z" }, OPTS);
    expect(fx.archetype).toBe("growing");
    const dates = new Set(fx.rows.map((r) => r.date));
    expect([...dates].every((d) => d >= "2026-10-19")).toBe(true);
    expect(dates.size).toBe(6);
    const none = generatePageFixture({ ...trackPage, publishedAt: "2026-12-02" }, OPTS);
    expect(none.rows).toHaveLength(0);
  });
});

describe("archetype shapes (checked through computeGscSignals)", () => {
  const signalsFor = (archetype: GscArchetype, i: number) =>
    computeGscSignals(generatePageFixture(pageWithUrl(i), { ...OPTS, archetype }).rows);

  it("decaying pages lose 30–70%-ish of clicks over the last weeks", () => {
    for (let i = 0; i < 10; i++) {
      const fx = generatePageFixture(pageWithUrl(i), { ...OPTS, archetype: "decaying" });
      const byWeek = new Map<string, number>();
      for (const r of fx.rows) byWeek.set(r.date, (byWeek.get(r.date) ?? 0) + r.clicks);
      const weekly = [...byWeek.values()];
      const early = weekly.slice(0, 8).reduce((a, b) => a + b, 0) / 8;
      const lastWeek = weekly.at(-1)!;
      expect(lastWeek / early).toBeLessThan(0.8);
      expect(lastWeek / early).toBeGreaterThan(0.15);
      const s = computeGscSignals(fx.rows);
      expect(s.decay).toBeGreaterThan(0.15);
    }
  });

  it("striking-distance pages expose page-2 queries with solid impressions", () => {
    for (let i = 0; i < 10; i++) {
      const s = signalsFor("striking_distance", i);
      expect(s.strikingQueries.length).toBeGreaterThan(0);
      expect(s.strikingScore).toBeGreaterThan(0.3);
    }
  });

  it("ctr_drop pages keep impressions/position while CTR falls", () => {
    for (let i = 0; i < 10; i++) {
      const s = signalsFor("ctr_drop", i);
      expect(s.ctrDrop).toBeGreaterThan(0.15);
      expect(Math.abs(s.impressionsRecent4w - s.impressionsPrior8wAvg) / s.impressionsPrior8wAvg).toBeLessThan(0.15);
    }
  });

  it("stable and growing pages show no meaningful decay", () => {
    for (let i = 0; i < 10; i++) {
      expect(signalsFor("growing", i).decay).toBe(0);
      expect(signalsFor("stable", i).decay).toBeLessThan(0.2);
    }
  });
});
