import { describe, expect, it } from "vitest";
import {
  findCannibalization,
  findPageClusters,
  isGenericHeading,
  newHeadingsIntroduced,
  slugText,
  tokenOverlap,
  trigramSimilarity,
  trigrams,
  type CannibalizationPage,
} from "./cannibalization.js";

const AEO: CannibalizationPage = {
  url: "https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide",
  path: "/blogs/what-is-answer-engine-optimization-complete-guide",
  title: "What Is Answer Engine Optimization (AEO)? The Complete Guide",
  h1: "What Is Answer Engine Optimization (AEO)? The Complete Guide",
  headings: ["How answer engines choose sources", "AEO vs SEO", "FAQs", "Key takeaways"],
};
const BUYER: CannibalizationPage = {
  url: "https://maintouch.com/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey",
  path: "/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey",
  title: "Mapping keywords to every stage of the buyer journey",
  h1: "Mapping keywords to every stage of the buyer journey",
  headings: ["Why keyword mapping matters", "Conclusion"],
};
const GA4: CannibalizationPage = {
  url: "https://maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4",
  path: "/blogs/how-to-track-ai-referred-traffic-in-ga4",
  title: "How to track AI-referred traffic in GA4",
  h1: "How to track AI-referred traffic in GA4",
  headings: ["Create a custom channel group", "Frequently asked questions"],
};
const FUNNEL: CannibalizationPage = {
  url: "https://maintouch.com/blogs/what-is-an-seo-funnel",
  path: "/blogs/what-is-an-seo-funnel",
  title: "What is an SEO funnel? A complete guide for B2B SaaS",
  h1: "What is an SEO funnel?",
  headings: ["Funnel stages compared", "FAQ"],
};
const CORPUS = [AEO, BUYER, GA4, FUNNEL];

describe("trigrams / trigramSimilarity (pg_trgm semantics)", () => {
  it("pads each word with two leading spaces and one trailing space", () => {
    expect([...trigrams("word")].sort()).toEqual(["  w", " wo", "ord", "rd ", "wor"].sort());
    expect(trigrams("Word, WORD!").size).toBe(5);
    expect(trigrams("a")).toEqual(new Set(["  a", " a "]));
    expect(trigrams("—").size).toBe(0);
  });

  it("matches known Postgres values", () => {
    // SELECT similarity('word', 'two words') → 0.36363637 (4 shared / 11 total)
    expect(trigramSimilarity("word", "two words")).toBeCloseTo(0.36363637, 6);
    expect(trigramSimilarity("same text", "same text")).toBe(1);
    expect(trigramSimilarity("", "anything")).toBe(0);
    expect(trigramSimilarity("abc", "xyz")).toBe(0);
  });
});

describe("tokenOverlap", () => {
  it("is Jaccard over stopword-stripped, singularized tokens", () => {
    expect(tokenOverlap("What is answer engine optimization?", AEO.title)).toBeCloseTo(3 / 6, 10);
    expect(tokenOverlap("Keyword mapping for the buyer journey", BUYER.title)).toBeCloseTo(4 / 5, 10);
    expect(tokenOverlap("the of and", "what is")).toBe(0);
  });
});

describe("helpers", () => {
  it("slugText turns the last path segment into words", () => {
    expect(slugText("/blogs/what-is-answer-engine-optimization-complete-guide/")).toBe(
      "what is answer engine optimization complete guide",
    );
    expect(slugText("/")).toBe("");
    expect(slugText("/docs/ga4_setup.html?x=1")).toBe("ga4 setup");
  });

  it("isGenericHeading recognizes boilerplate sections", () => {
    for (const h of ["FAQs", "Frequently asked questions", "Key takeaways", "Conclusion", "Table of contents", "Next steps", "What is it?"]) {
      expect({ h, generic: isGenericHeading(h) }).toEqual({ h, generic: true });
    }
    expect(isGenericHeading("AEO vs SEO")).toBe(false);
    expect(isGenericHeading("Content refresh FAQ")).toBe(false);
  });
});

describe("findCannibalization", () => {
  it("flags a new AEO heading on the SEO-funnel page against the AEO guide", () => {
    const conflicts = findCannibalization(["What is answer engine optimization?"], FUNNEL.url, CORPUS);
    expect(conflicts).toHaveLength(1);
    const [c] = conflicts;
    expect(c).toMatchObject({ competingUrl: AEO.url, candidate: "What is answer engine optimization?" });
    expect(["warn", "block"]).toContain(c!.severity);
    // strongest field is the slug (trigram 0.70 → block); the title alone would warn (0.61)
    expect(c!.matchedField).toBe("slug");
    expect(c!.severity).toBe("block");
    expect(trigramSimilarity("What is answer engine optimization?", AEO.title)).toBeGreaterThanOrEqual(0.45);
  });

  it("warns (not blocks) on a looser topical overlap", () => {
    const conflicts = findCannibalization(["answer engine optimization"], FUNNEL.url, [AEO]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.severity).toBe("warn");
  });

  it("does not flag unrelated topics", () => {
    expect(trigramSimilarity("How to track AI-referred traffic in GA4", BUYER.title)).toBeLessThan(0.1);
    expect(findCannibalization(["How to track AI-referred traffic in GA4"], FUNNEL.url, [BUYER])).toEqual([]);
    expect(findCannibalization(["How to measure AEO visibility"], FUNNEL.url, [BUYER, GA4])).toEqual([]);
  });

  it("requires a shared content token (template-only trigram overlap is ignored)", () => {
    // "What is AEO?" vs "What is SEO?" has trigram 0.6 purely from "what is".
    expect(trigramSimilarity("What is AEO?", "What is SEO?")).toBeCloseTo(0.6, 5);
    const seo: CannibalizationPage = { url: "https://maintouch.com/blogs/seo", path: "/blogs/seo", title: "What is SEO?", h1: "What is SEO?", headings: [] };
    expect(findCannibalization(["What is AEO?"], FUNNEL.url, [seo])).toEqual([]);
  });

  it("skips generic headings as candidates and as matches", () => {
    expect(findCannibalization(["FAQs", "Key takeaways", "Conclusion"], FUNNEL.url, CORPUS)).toEqual([]);
  });

  it("skips the page itself (www / trailing-slash insensitive)", () => {
    const self = "https://www.maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide/";
    expect(findCannibalization(["What is answer engine optimization?"], self, [AEO])).toEqual([]);
  });

  it("matches headings and keywords, keeps the strongest per (candidate, url), sorts desc", () => {
    const withKeywords: CannibalizationPage = { ...GA4, keywords: ["ga4 ai traffic report"] };
    const conflicts = findCannibalization(
      ["AEO vs SEO: key differences", "GA4 AI traffic report", "Keyword mapping for the buyer journey", "AEO vs SEO: key differences"],
      FUNNEL.url,
      [AEO, BUYER, withKeywords],
    );
    expect(conflicts.map((c) => [c.candidate, c.competingUrl, c.matchedField, c.severity])).toEqual([
      ["GA4 AI traffic report", GA4.url, "keyword", "block"],
      ["Keyword mapping for the buyer journey", BUYER.url, "slug", "block"],
      ["AEO vs SEO: key differences", AEO.url, "heading", "warn"],
    ]);
    for (let i = 1; i < conflicts.length; i++) {
      const prev = Math.max(conflicts[i - 1]!.similarity, conflicts[i - 1]!.tokenOverlap);
      const cur = Math.max(conflicts[i]!.similarity, conflicts[i]!.tokenOverlap);
      expect(prev).toBeGreaterThanOrEqual(cur);
    }
  });

  it("honours custom thresholds", () => {
    const loose = findCannibalization(["answer engine optimization"], FUNNEL.url, [AEO], { warnThreshold: 0.3, blockThreshold: 0.45 });
    expect(loose[0]!.severity).toBe("block");
    expect(findCannibalization(["answer engine optimization"], FUNNEL.url, [AEO], { warnThreshold: 0.9 })).toEqual([]);
  });
});

describe("findCannibalization — single-shared-token false positives (round-1 eval regression)", () => {
  it("does not block 'how to do seo yourself' against a generic 'What Is SEO' heading", () => {
    const corpus = [
      { url: "https://maintouch.com/blogs/aeo-vs-seo-guide", title: "AEO vs SEO: a practical guide", h1: "AEO vs SEO", path: "/blogs/aeo-vs-seo-guide", headings: ["What Is SEO"] },
    ];
    const conflicts = findCannibalization(["how to do seo yourself"], "https://maintouch.com/blogs/how-to-do-seo-yourself", corpus);
    expect(conflicts.filter((c) => c.severity === "block")).toEqual([]);
  });
  it("still blocks a genuine multi-token overlap ('profound aeo vs alternatives' vs slug 'profound alternatives')", () => {
    const corpus = [
      { url: "https://maintouch.com/blogs/profound-alternatives", title: "Best Profound Alternatives", h1: "Best Profound Alternatives", path: "/blogs/profound-alternatives", headings: [] },
    ];
    const conflicts = findCannibalization(["profound aeo vs alternatives"], "https://maintouch.com/blogs/profound-aeo-vs-alternatives", corpus);
    expect(conflicts[0]?.competingUrl).toBe("https://maintouch.com/blogs/profound-alternatives");
    expect(conflicts[0]?.severity).toBe("block");
  });
});

describe("newHeadingsIntroduced", () => {
  it("returns headings in proposed that were not in original (punctuation/case-insensitive)", () => {
    const original = "## What is an SEO funnel?\n\nBody.";
    const proposed = "## What is an SEO Funnel\n\nBody.\n\n### How does AEO fit the funnel?\n\n### How does AEO fit the funnel?\n\n```\n## code\n```";
    expect(newHeadingsIntroduced(original, proposed)).toEqual(["How does AEO fit the funnel?"]);
    expect(newHeadingsIntroduced("no headings", "plain text")).toEqual([]);
  });
});

describe("findPageClusters", () => {
  it("clusters near-duplicate pages and leaves distinct ones alone", () => {
    const aeoShort: CannibalizationPage = {
      url: "https://maintouch.com/blogs/what-is-aeo",
      path: "/blogs/what-is-answer-engine-optimization",
      title: "What is answer engine optimization?",
      h1: "What is answer engine optimization?",
      headings: [],
    };
    const tools2026: CannibalizationPage = {
      url: "https://maintouch.com/blogs/best-ai-seo-tools-2026",
      path: "/blogs/best-ai-seo-tools-2026",
      title: "Best AI SEO tools in 2026",
      h1: "Best AI SEO tools in 2026",
      headings: [],
    };
    const toolsTop: CannibalizationPage = {
      url: "https://maintouch.com/blogs/top-ai-seo-tools",
      path: "/blogs/top-ai-seo-tools",
      title: "Top AI SEO tools for 2026",
      h1: "Top AI SEO tools for 2026",
      headings: [],
    };
    const salesFunnel: CannibalizationPage = {
      url: "https://maintouch.com/blogs/what-is-a-sales-funnel",
      path: "/blogs/what-is-a-sales-funnel",
      title: "What is a sales funnel?",
      h1: "What is a sales funnel?",
      headings: [],
    };
    const clusters = findPageClusters([AEO, BUYER, GA4, FUNNEL, aeoShort, tools2026, toolsTop, salesFunnel]);
    expect(clusters.map((c) => c.urls)).toEqual([
      [toolsTop.url, tools2026.url].sort(),
      [aeoShort.url, AEO.url].sort(),
    ]);
    expect(clusters[1]!.reason).toMatch(/trigram \d\.\d\d, tokens \d\.\d\d/);
    // "What is an SEO funnel?" vs "What is a sales funnel?" shares only the template → not clustered
    expect(clusters.flatMap((c) => c.urls)).not.toContain(salesFunnel.url);
  });

  it("returns no clusters for a single page or empty input", () => {
    expect(findPageClusters([AEO])).toEqual([]);
    expect(findPageClusters([])).toEqual([]);
  });
});
