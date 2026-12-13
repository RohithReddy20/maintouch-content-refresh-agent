import { describe, expect, it } from "vitest";
import { compileBannedClaim } from "@maintouch/shared";
import { AUTO_LOCKED_PATHS, type BrandProfile } from "@maintouch/shared/schemas";
import type { GenerateStructuredOptions, LlmProvider, LlmResult } from "../llm/types.js";
import {
  GENERIC_BANNED_CLAIMS,
  dedupeFacts,
  extractPageFacts,
  gateFacts,
  sanitizeProfile,
  selectBrandSourcePages,
  voiceExcerpt,
  type ExtractedFact,
} from "./extract.js";

const PAGE = {
  id: "page-1",
  url: "https://maintouch.com/customers/extend",
  pageType: "customer" as const,
  title: "Extend case study",
  markdown: [
    "# Extend grew search traffic 330% with Maintouch",
    "Extend’s documentation site was barely visible to Google. Only 321 of 1,093 pages showed up in search.",
    "Maintouch **integrates** with [Sitecore](/integrations/sitecore) and Webflow.",
    "| Plan | Price |\n| --- | --- |\n| Analytics & Visibility | $149/month |",
  ].join("\n\n"),
};

const fact = (evidenceSnippet: string, statement = "Some fact.", confidence = 0.9): ExtractedFact => ({
  category: "metric",
  statement,
  evidenceSnippet,
  confidence,
});

describe("gateFacts (deterministic verbatim grounding)", () => {
  it("accepts snippets found verbatim modulo whitespace, typography, quotes and markdown syntax", () => {
    const res = gateFacts(PAGE, [
      fact("Only 321 of 1,093 pages showed up in search."),
      fact("Extend's documentation site was barely visible to Google."), // straight vs curly apostrophe
      fact("Maintouch integrates with Sitecore and Webflow."), // link + emphasis syntax dropped
      fact('"Extend grew search traffic 330% with Maintouch"'), // wrapped in quotes, heading text
      fact("Analytics & Visibility | $149/month"), // table row
      fact("  Only 321 of   1,093 pages\nshowed up in search. "),
    ]);
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toHaveLength(6);
    expect(res.accepted[3]!.evidenceSnippet).toBe("Extend grew search traffic 330% with Maintouch");
    for (const f of res.accepted) {
      expect(f.sourceUrl).toBe(PAGE.url);
      expect(f.sourcePageId).toBe(PAGE.id);
    }
  });

  it("rejects paraphrases, elisions, inflated numbers, too-long and blank snippets", () => {
    const longSnippet = `${"Only 321 of 1,093 pages showed up in search. ".repeat(10)}`;
    const res = gateFacts({ ...PAGE, markdown: `${PAGE.markdown}\n\n${longSnippet}` }, [
      fact("Extend's docs site was barely visible to Google."),
      fact("Only 321 … pages showed up in search."),
      fact("Extend grew search traffic 400% with Maintouch"),
      fact(longSnippet.trim()),
      fact("   "),
    ]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected.map((r) => r.reason)).toEqual(["not_verbatim", "not_verbatim", "not_verbatim", "too_long", "empty_snippet"]);
  });
});

/** Minimal inline LlmProvider for tests (not the MockProvider module). */
function fakeLlm(respond: (opts: GenerateStructuredOptions<unknown>) => unknown) {
  const calls: GenerateStructuredOptions<unknown>[] = [];
  const llm: LlmProvider = {
    name: "mock",
    async generateText() {
      throw new Error("generateText not used by the brand extractor");
    },
    async generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
      calls.push(opts as GenerateStructuredOptions<unknown>);
      const data = opts.schema.parse(respond(opts as GenerateStructuredOptions<unknown>));
      return {
        data,
        rawText: JSON.stringify(data),
        provider: "mock",
        engine: "fake:test",
        model: "fake-model-1",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, costIsEstimate: true, latencyMs: 1 },
      };
    },
  };
  return { llm, calls };
}

describe("extractPageFacts", () => {
  it("calls the provider with the PageFacts contract and gates the result", async () => {
    const { llm, calls } = fakeLlm(() => ({
      facts: [
        { category: "metric", statement: "Only 321 of Extend's 1,093 docs pages were indexed.", evidenceSnippet: "Only 321 of 1,093 pages showed up in search.", confidence: 0.95 },
        { category: "integration", statement: "Maintouch integrates with Sitecore.", evidenceSnippet: "Maintouch integrates with Sitecore and Webflow.", confidence: 0.9 },
        { category: "metric", statement: "Extend grew traffic 500%.", evidenceSnippet: "Extend grew search traffic 500% with Maintouch", confidence: 0.9 },
      ],
    }));
    const out = await extractPageFacts(llm, { brandName: "Maintouch", domain: "maintouch.com", workspaceId: "ws-1" }, PAGE);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tier: "standard", schemaName: "PageFacts", meta: { purpose: "brand_fact_extract", workspaceId: "ws-1" } });
    expect(calls[0]!.prompt).toContain(PAGE.url);
    expect(calls[0]!.prompt).toContain(PAGE.markdown);
    expect(calls[0]!.system).toMatch(/character-for-character/);
    expect(out.proposed).toBe(3);
    expect(out.model).toBe("fake-model-1");
    expect(out.accepted.map((f) => f.category)).toEqual(["metric", "integration"]);
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0]!.reason).toBe("not_verbatim");
  });

  it("rejects provider output that violates the schema (no sourceUrl needed, category enum enforced)", async () => {
    const { llm } = fakeLlm(() => ({ facts: [{ category: "rumor", statement: "x", evidenceSnippet: "y", confidence: 1 }] }));
    await expect(extractPageFacts(llm, { brandName: "M", domain: "m.com", workspaceId: "w" }, PAGE)).rejects.toThrow();
  });
});

describe("dedupeFacts", () => {
  it("merges near-identical statements keeping the higher-confidence one, but never merges different numbers", () => {
    const out = dedupeFacts([
      { statement: "Maintouch integrates with Sitecore.", confidence: 0.8, id: 1 },
      { statement: "Maintouch integrates with Sitecore", confidence: 0.95, id: 2 },
      { statement: "Maintouch offers 180+ integrations.", confidence: 0.9, id: 3 },
      { statement: "Maintouch offers 185 integrations.", confidence: 0.9, id: 4 },
      { statement: "Maintouch publishes to Webflow.", confidence: 0.9, id: 5 },
    ]);
    expect(out.map((f) => f.id)).toEqual([2, 3, 4, 5]);
  });
});

describe("sanitizeProfile", () => {
  const base: BrandProfile = {
    brandName: "Maintouch",
    domain: "maintouch.com",
    positioning: "AI marketing agents for SEO and AEO.",
    voice: {
      toneDescriptors: ["direct", "Direct", "operator-minded"],
      guidelines: ["Lead with numbers."],
      excerpts: [
        { excerpt: "Only 321 of 1,093 pages showed up in search.", sourceUrl: "https://maintouch.com/customers/extend/", trait: "data-led" },
        { excerpt: "We guarantee page one in a week.", sourceUrl: PAGE.url, trait: "bold" },
        { excerpt: "Only 321 of 1,093 pages showed up in search.", sourceUrl: "https://maintouch.com/not-crawled", trait: "x" },
      ],
    },
    icp: { summary: "B2B marketers", roles: ["Head of Growth"], companyTypes: ["B2B SaaS"], painPoints: ["AI search visibility"] },
    allowedClaims: ["Extend grew search traffic 330%"],
    bannedClaims: ["guaranteed #1 ranking"],
    competitorFraming: ["Stay factual."],
    competitors: ["Peec AI"],
    lockedPages: ["/blogs/x", "not-a-path"],
    lockedSections: [
      { path: "/platform/editor", anchor: "try-the-editor", reason: "model" },
      { path: "/platform/editor", anchor: "made-up-anchor", reason: "model" },
    ],
  };

  const { profile, droppedExcerpts } = sanitizeProfile(base, {
    pageTextByUrl: new Map([[PAGE.url, PAGE.markdown]]),
    lockedPagePaths: ["/resources/othership-demo-promo-terms"],
    lockedSections: [{ path: "/pricing", anchor: "compare-plans", reason: "pricing table (auto-detected at crawl)" }],
    knownAnchors: new Map([["/platform/editor", new Set(["try-the-editor"])]]),
    brandName: "Maintouch",
    domain: "maintouch.com",
  });

  it("keeps only voice excerpts that are verbatim in their (crawled) source page", () => {
    expect(profile.voice.excerpts).toEqual([
      { excerpt: "Only 321 of 1,093 pages showed up in search.", sourceUrl: PAGE.url, trait: "data-led" },
    ]);
    expect(droppedExcerpts).toHaveLength(2);
    expect(profile.voice.toneDescriptors).toEqual(["direct", "operator-minded"]);
  });

  it("uses an evidenced business name independently of a workspace label and never accepts a different domain", () => {
    const context = {
      pageTextByUrl: new Map([["https://example.com/", "# Cedar Books\n\nCedar Books is an independent bookshop."]]),
      lockedPagePaths: ["/"], lockedSections: [], knownAnchors: new Map<string, Set<string>>(),
      brandName: "Production website", domain: "example.com",
    };
    const extracted = sanitizeProfile({ ...base, brandName: "Cedar Books", domain: "invented.example.org" }, context).profile;
    expect(extracted.brandName).toBe("Cedar Books");
    expect(extracted.domain).toBe("example.com");
    const invented = sanitizeProfile({ ...base, brandName: "Invented Business" }, context).profile;
    expect(invented.brandName).toBe("Production website");
  });

  it("forces locked pages/sections and generic banned-claim guardrails", () => {
    for (const p of AUTO_LOCKED_PATHS) expect(profile.lockedPages).toContain(p);
    expect(profile.lockedPages).toContain("/resources/othership-demo-promo-terms");
    expect(profile.lockedPages).toContain("/blogs/x");
    expect(profile.lockedPages).not.toContain("not-a-path");
    expect(profile.lockedSections).toEqual([
      { path: "/pricing", anchor: "compare-plans", reason: "pricing table (auto-detected at crawl)" },
      { path: "/platform/editor", anchor: "try-the-editor", reason: "model" },
    ]);
    expect(profile.bannedClaims[0]).toBe("guaranteed #1 ranking");
    for (const g of GENERIC_BANNED_CLAIMS) expect(profile.bannedClaims).toContain(g);
  });

  it("generic guardrails are valid, clearly labelled regex matchers", () => {
    const matchers = GENERIC_BANNED_CLAIMS.map((g) => {
      expect(g).toMatch(/^\/\(\?<generic_guardrail>/);
      const m = compileBannedClaim(g);
      expect(m).not.toBeNull();
      return m!;
    });
    const hits = (text: string) => matchers.some((m) => m.match(text) !== null);
    expect(hits("We guarantee #1 rankings on Google.")).toBe(true);
    expect(hits("Maintouch is guaranteed to rank you in ChatGPT.")).toBe(true);
    expect(hits("Maintouch is an official Google partner.")).toBe(true);
    expect(hits("Endorsed by OpenAI.")).toBe(true);
    expect(hits("All customers see an average 300% traffic lift.")).toBe(true);
    expect(hits("Get instant rankings.")).toBe(true);
    expect(hits("Extend grew search traffic 330% and built a top of funnel that runs itself.")).toBe(false);
    expect(hits("Track how ChatGPT, Claude, Gemini, Perplexity, and AI Overviews talk about your brand.")).toBe(false);
  });
});

describe("source page selection & voice excerpts", () => {
  it("selects product/customer/integration/research pages (never blogs, legal, resources), prioritised and capped", () => {
    const mk = (path: string, pageType: string) => ({ path, pageType: pageType as never, url: `https://maintouch.com${path}` });
    const pages = [
      mk("/blogs/a", "blog"),
      mk("/integrations/sitecore", "integration"),
      mk("/privacy-policy", "legal"),
      mk("/research/x", "research"),
      mk("/resources/webhooks", "resource"),
      mk("/customers/extend", "customer"),
      mk("/integrations", "integration"),
      mk("/marketing-agents", "other"),
      mk("/events", "other"),
      mk("/platform/editor", "platform"),
      mk("/", "home"),
      mk("/about", "about"),
      mk("/pricing", "pricing"),
      mk("/solutions/saas", "solution"),
      mk("/demo", "demo"),
    ];
    expect(selectBrandSourcePages(pages).map((p) => p.path)).toEqual([
      "/",
      "/about",
      "/pricing",
      "/marketing-agents",
      "/platform/editor",
      "/solutions/saas",
      "/customers/extend",
      "/integrations",
      "/research/x",
      "/integrations/sitecore",
    ]);
    expect(selectBrandSourcePages(pages, 3).map((p) => p.path)).toEqual(["/", "/about", "/pricing"]);
  });

  it("can use unconventional business pages when no recognized brand source exists", () => {
    const sources = selectBrandSourcePages([
      { url: "https://example.com/our-work", path: "/our-work", pageType: "other" as const },
      { url: "https://example.com/blog/news", path: "/blog/news", pageType: "blog" as const },
      { url: "https://example.com/privacy", path: "/privacy", pageType: "legal" as const },
    ]);
    expect(sources.map((p) => p.path)).toEqual(["/our-work"]);
  });

  it("voiceExcerpt trims at a paragraph boundary", () => {
    const md = `# T\n\n${"a".repeat(700)}\n\n${"b".repeat(700)}`;
    expect(voiceExcerpt(md, 1200)).toBe(`# T\n\n${"a".repeat(700)}`);
    expect(voiceExcerpt("short", 1200)).toBe("short");
  });
});
