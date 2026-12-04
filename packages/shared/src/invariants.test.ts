import { describe, expect, it } from "vitest";
import type { InvariantId, PageSection, RefreshHunk } from "./schemas.js";
import { AUTO_LOCKED_PATHS } from "./schemas.js";
import { checkInvariants, compileBannedClaim, markdownProblems, type InvariantContext } from "./invariants.js";

const URL_ = "https://maintouch.com/blogs/what-is-an-seo-funnel";

const INTRO =
  "An SEO funnel maps the content you publish to the stages buyers move through, from first search to signed contract. In 2026, AI answer engines sit at the top of that funnel too.\n\nIf you are new to AEO, start with our [AEO guide](https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide).";
const WHAT =
  "An SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.\n\n- **TOFU:** informational queries like \"what is AEO\"\n- **MOFU:** comparison queries such as \"AEO vs SEO\"\n- **BOFU:** high-intent queries like \"best AI SEO agent\"\n\nRead more in [mapping keywords to the buyer journey](/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey). For outside data, see [Ahrefs' funnel study](https://ahrefs.com/blog/seo-funnel/) or jump to [measuring performance](#measuring-funnel-performance).";
const MEASURE =
  "Track organic sessions, assisted conversions and AI-referred visits. Our guide to [tracking AI-referred traffic in GA4](https://www.maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4/) walks through the setup.\n\nMost teams review these numbers monthly. Pair them with Maintouch's [pricing](https://maintouch.com/pricing) calculator when you model the ROI of a refresh program across dozens of older posts and many quarters of decaying traffic.";
const CTA =
  "Maintouch keeps every stage of your funnel fresh, cited and on-brand.\n\n[Book a demo](https://maintouch.com/demo)\n\nPlans start at $49/month, billed annually.\n\n© 2026 Maintouch. All rights reserved.";

function sections(): PageSection[] {
  return [
    { heading: "", anchor: "__intro", level: 1, order: 0, markdown: INTRO },
    { heading: "What is an SEO funnel?", anchor: "what-is-an-seo-funnel", level: 2, order: 1, markdown: WHAT },
    { heading: "Measuring funnel performance", anchor: "measuring-funnel-performance", level: 3, order: 2, markdown: MEASURE },
    { heading: "Ready to automate your SEO funnel?", anchor: "ready-to-automate", level: 2, order: 3, markdown: CTA },
  ];
}

function hunk(partial: Partial<RefreshHunk> & Pick<RefreshHunk, "anchor" | "originalText" | "proposedText">): RefreshHunk {
  return {
    sectionHeading: "",
    changeType: "tighten_structure",
    rationale: "test",
    evidenceSignals: [],
    citedUrls: [],
    riskLevel: "low",
    ...partial,
  };
}

/** A realistic, compliant 2-hunk draft. */
function goodHunks(): RefreshHunk[] {
  return [
    hunk({
      anchor: "what-is-an-seo-funnel",
      changeType: "add_aeo_answer",
      originalText:
        "An SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.",
      proposedText:
        "**Short answer:** an SEO funnel groups pages by search intent so every buyer stage has a page that answers it.\n\nAn SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.",
    }),
    hunk({
      anchor: "measuring-funnel-performance",
      changeType: "add_internal_link",
      // whitespace drift + relative form of an absolute www link must still count as preserved
      originalText:
        "Track organic sessions, assisted conversions and AI-referred visits. Our guide to [tracking AI-referred traffic in GA4](https://www.maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4/)   walks through the setup.",
      proposedText:
        "Track organic sessions, assisted conversions and AI-referred visits. Our guide to [tracking AI-referred traffic in GA4](/blogs/how-to-track-ai-referred-traffic-in-ga4) walks through the setup, and [our AEO guide](/blogs/what-is-answer-engine-optimization-complete-guide) explains what to measure.",
    }),
  ];
}

function ctx(overrides: Partial<InvariantContext> = {}, page: Partial<InvariantContext["page"]> = {}): InvariantContext {
  return {
    page: {
      url: URL_,
      path: "/blogs/what-is-an-seo-funnel",
      canonicalUrl: "https://www.maintouch.com/blogs/what-is-an-seo-funnel/",
      sections: sections(),
      internalLinks: [],
      locked: false,
      lockedSections: [],
      markdown: "",
      ...page,
    },
    hunks: goodHunks(),
    siteOrigin: "https://maintouch.com",
    lockedPaths: [...AUTO_LOCKED_PATHS],
    lockedAnchors: [],
    bannedClaims: ["guaranteed rankings", "/#1\\s+(?:in|on)\\s+google/i"],
    ...overrides,
  };
}

function check(report: ReturnType<typeof checkInvariants>, id: InvariantId) {
  const c = report.checks.find((x) => x.id === id);
  if (!c) throw new Error(`missing check ${id}`);
  return c;
}

describe("checkInvariants — happy path", () => {
  it("passes a surgical, compliant draft on all six checks", () => {
    const report = checkInvariants(ctx());
    expect(report.checks.map((c) => c.id)).toEqual([
      "internal_links_preserved",
      "url_canonical_unchanged",
      "locked_content_untouched",
      "diff_budget",
      "banned_claims",
      "structure_and_anchor_match",
    ]);
    for (const c of report.checks) expect({ id: c.id, passed: c.passed, details: c.details }).toMatchObject({ passed: true });
    expect(report.passed).toBe(true);
    expect(report.hunkPassed).toEqual([true, true]);
    expect(report.diffRatio).toBeGreaterThan(0);
    expect(report.diffRatio).toBeLessThan(0.45);
  });
});

describe("1. internal_links_preserved", () => {
  it("fails a hunk that silently drops an internal link and names it", () => {
    const hunks = [
      ...goodHunks(),
      hunk({
        anchor: "what-is-an-seo-funnel",
        originalText: "Read more in [mapping keywords to the buyer journey](/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey).",
        proposedText: "Map every keyword to a buyer stage before you write.",
      }),
    ];
    const report = checkInvariants(ctx({ hunks }));
    const c = check(report, "internal_links_preserved");
    expect(c.passed).toBe(false);
    expect(c.offendingHunks).toEqual([2]);
    expect(c.details).toContain("hunk 2 dropped internal link https://maintouch.com/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey");
    expect(c.details).toContain("mapping keywords to the buyer journey");
    expect(report.passed).toBe(false);
    expect(report.hunkPassed).toEqual([true, true, false]);
  });

  it("allows dropping links explicitly flagged dead (any URL form)", () => {
    const hunks = [
      hunk({
        anchor: "__intro",
        originalText: "If you are new to AEO, start with our [AEO guide](https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide).",
        proposedText: "If you are new to AEO, start with the basics below.",
      }),
    ];
    expect(check(checkInvariants(ctx({ hunks })), "internal_links_preserved").passed).toBe(false);
    const c = check(
      checkInvariants(ctx({ hunks, deadLinks: ["https://www.maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide/"] })),
      "internal_links_preserved",
    );
    expect(c.passed).toBe(true);
    expect(c.details).toContain("dead link");
  });

  it("ignores external links and in-page #jump links", () => {
    const hunks = [
      hunk({
        anchor: "what-is-an-seo-funnel",
        originalText:
          "For outside data, see [Ahrefs' funnel study](https://ahrefs.com/blog/seo-funnel/) or jump to [measuring performance](#measuring-funnel-performance).",
        proposedText: "For outside data, see industry funnel studies.",
      }),
    ];
    expect(check(checkInvariants(ctx({ hunks })), "internal_links_preserved").passed).toBe(true);
  });
});

describe("1b. internal link integrity for ADDED links (knownInternalUrls)", () => {
  const known = [
    "https://maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4",
    "https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide",
  ];
  it("passes when every added internal link resolves to a known live page (any URL form)", () => {
    const c = check(checkInvariants(ctx({ knownInternalUrls: known })), "internal_links_preserved");
    expect(c.passed).toBe(true);
    expect(c.details).toContain("added internal link(s) all resolve to live pages");
  });
  it("fails a hunk that invents an internal URL not in the crawl", () => {
    const hunks = [
      hunk({
        anchor: "what-is-an-seo-funnel",
        originalText: "Map every keyword to a buyer stage.",
        proposedText: "Map every keyword to a buyer stage. See [our funnel template](/blogs/seo-funnel-template-2027).",
      }),
    ];
    const c = check(checkInvariants(ctx({ hunks, knownInternalUrls: known })), "internal_links_preserved");
    expect(c.passed).toBe(false);
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toContain("https://maintouch.com/blogs/seo-funnel-template-2027");
    expect(c.details).toContain("not a known live page");
  });
  it("fails a hunk that adds a self-link to the page being refreshed", () => {
    const hunks = [
      hunk({
        anchor: "what-is-an-seo-funnel",
        originalText: "Map every keyword to a buyer stage.",
        proposedText: "Map every keyword to a [buyer stage](https://www.maintouch.com/blogs/what-is-an-seo-funnel/).",
      }),
    ];
    const c = check(
      checkInvariants(ctx({ hunks, knownInternalUrls: [...known, "https://maintouch.com/blogs/what-is-an-seo-funnel"] })),
      "internal_links_preserved",
    );
    expect(c.passed).toBe(false);
    expect(c.details).toContain("self-link");
  });
  it("does not check added links when knownInternalUrls is omitted (back-compat)", () => {
    const hunks = [
      hunk({ anchor: "what-is-an-seo-funnel", originalText: "Map every keyword to a buyer stage.", proposedText: "Map every keyword to a buyer stage. See [x](/blogs/nope)." }),
    ];
    expect(check(checkInvariants(ctx({ hunks })), "internal_links_preserved").passed).toBe(true);
  });
});

describe("2. url_canonical_unchanged", () => {
  it("fails hunks targeting reserved metadata anchors", () => {
    const hunks = [hunk({ anchor: "__canonical", originalText: "x", proposedText: "https://maintouch.com/blogs/seo-funnel" })];
    const c = check(checkInvariants(ctx({ hunks })), "url_canonical_unchanged");
    expect(c.passed).toBe(false);
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toContain('reserved metadata anchor "__canonical"');
  });

  it("fails hunks that introduce canonical tags, <meta> or slug/canonical front matter", () => {
    const base = "Most teams review these numbers monthly.";
    const hunks = [
      hunk({ anchor: "measuring-funnel-performance", originalText: base, proposedText: `${base}\n\n<link rel="canonical" href="https://maintouch.com/x">` }),
      hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: 'In 2026, <meta name="robots" content="noindex">' }),
      hunk({ anchor: "what-is-an-seo-funnel", originalText: "- **BOFU:** high-intent", proposedText: "slug: seo-funnel-guide\n- **BOFU:** high-intent" }),
    ];
    const c = check(checkInvariants(ctx({ hunks })), "url_canonical_unchanged");
    expect(c.offendingHunks).toEqual([0, 1, 2]);
    expect(c.details).toContain('hunk 0 introduces <link rel="canonical">');
    expect(c.details).toContain("hunk 1 introduces <meta> tag");
    expect(c.details).toContain('hunk 2 introduces "slug:" front-matter line');
  });

  it("does not blame a hunk for a canonical code sample that already existed", () => {
    const sample = "```html\n<link rel=\"canonical\" href=\"https://example.com/page\">\n```";
    const secs = sections();
    secs[2]!.markdown += `\n\nAdd a canonical tag:\n\n${sample}`;
    const hunks = [
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: `Add a canonical tag:\n\n${sample}`,
        proposedText: `Add a self-referencing canonical tag:\n\n${sample}`,
      }),
    ];
    expect(check(checkInvariants(ctx({ hunks }, { sections: secs })), "url_canonical_unchanged").passed).toBe(true);
  });

  it("reports a pre-existing page canonical mismatch without blaming hunks", () => {
    const report = checkInvariants(ctx({}, { canonicalUrl: "https://maintouch.com/blogs/seo-funnel-guide" }));
    const c = check(report, "url_canonical_unchanged");
    expect(c.passed).toBe(false);
    expect(c.offendingHunks).toEqual([]);
    expect(c.details).toContain("pre-existing page issue");
    expect(report.passed).toBe(false);
    expect(report.hunkPassed).toEqual([true, true]);
  });

  it("treats an empty canonical as no mismatch", () => {
    expect(check(checkInvariants(ctx({}, { canonicalUrl: "" })), "url_canonical_unchanged").passed).toBe(true);
  });
});

describe("3. locked_content_untouched", () => {
  it("fails every hunk on a locked page", () => {
    const c = check(checkInvariants(ctx({}, { locked: true })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0, 1]);
    expect(c.details).toContain("is locked");
  });

  it("fails every hunk when the path is workspace-locked (trailing slash / case insensitive)", () => {
    const report = checkInvariants(ctx({ lockedPaths: ["/Pricing/"] }, { path: "/pricing", url: "https://maintouch.com/pricing", canonicalUrl: "" }));
    expect(check(report, "locked_content_untouched").offendingHunks).toEqual([0, 1]);
    expect(report.hunkPassed).toEqual([false, false]);
  });

  it("fails hunks on locked anchors from the workspace and from page.lockedSections", () => {
    const hunks = [
      ...goodHunks(),
      hunk({ anchor: "ready-to-automate", originalText: "Maintouch keeps every stage", proposedText: "Maintouch refreshes every stage" }),
    ];
    const viaWorkspace = check(checkInvariants(ctx({ hunks, lockedAnchors: ["ready-to-automate"] })), "locked_content_untouched");
    expect(viaWorkspace.offendingHunks).toEqual([2]);
    expect(viaWorkspace.details).toContain('hunk 2 edits locked section "ready-to-automate"');
    const viaPage = check(checkInvariants(ctx({ hunks }, { lockedSections: ["measuring-funnel-performance"] })), "locked_content_untouched");
    expect(viaPage.offendingHunks).toEqual([1]);
  });

  it("catches a mislabelled anchor whose originalText lives in a locked section", () => {
    const hunks = [hunk({ anchor: "__intro", originalText: "Plans start at $49/month", proposedText: "Plans start at $39/month" })];
    const c = check(checkInvariants(ctx({ hunks }, { lockedSections: ["ready-to-automate"] })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toContain('lives in locked section "ready-to-automate"');
  });

  it("fails hunks that rewrite CTA, pricing or legal lines even in unlocked sections", () => {
    const hunks = [
      hunk({ anchor: "ready-to-automate", originalText: "[Book a demo](https://maintouch.com/demo)", proposedText: "[Start for free](https://maintouch.com/demo)" }),
      hunk({ anchor: "ready-to-automate", originalText: "Plans start at $49/month, billed annually.", proposedText: "Plans start at $39/month." }),
      hunk({ anchor: "ready-to-automate", originalText: "© 2026 Maintouch. All rights reserved.", proposedText: "© 2027 Maintouch." }),
    ];
    const c = check(checkInvariants(ctx({ hunks })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0, 1, 2]);
    expect(c.details).toContain("hunk 0 modifies locked CTA content");
    expect(c.details).toContain("hunk 1 modifies locked pricing content");
    expect(c.details).toContain("hunk 2 modifies locked legal content");
  });

  it("fails hunks that rewrite free-tier / trial offer copy (round-2 regressions from real maintouch.com drafts)", () => {
    const secs = sections();
    const freeTier =
      "The free tier tracks 35 prompts across 5 engines, free for a full year. You can start for free. The free tier covers 35 prompts across 5 engines, free for a full year.";
    const noCard =
      "The free tier at maintouch.com/free tracks 35 prompts across all five engines for a full year — no credit card required. Claude is included, which Profound gates behind enterprise pricing.";
    secs[2]!.markdown += `\n\n${freeTier}\n\n${noCard}`;
    const hunks = [
      hunk({
        anchor: "measuring-funnel-performance",
        changeType: "update_stats",
        originalText: freeTier,
        proposedText:
          "Analytics & Visibility starts at $149 per month and includes a 5-day free trial with no sales call needed.",
      }),
      hunk({
        anchor: "measuring-funnel-performance",
        changeType: "update_stats",
        originalText: noCard,
        proposedText: "Analytics & Visibility starts at $149/month, with a 5-day free trial and no sales call needed.",
      }),
    ];
    const c = check(checkInvariants(ctx({ hunks }, { sections: secs })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0, 1]);
    expect(c.details).toContain("hunk 0 modifies locked offer content");
    expect(c.details).toContain("hunk 1 modifies locked offer content");
  });

  it("treats 'starts at $N' as pricing but leaves ordinary prose with numbers alone", () => {
    const secs = sections();
    secs[2]!.markdown += "\n\nThe Marketing Agent Platform starts at $2,999.";
    const priced = hunk({
      anchor: "measuring-funnel-performance",
      originalText: "The Marketing Agent Platform starts at $2,999.",
      proposedText: "The Marketing Agent Platform starts at $3,499.",
    });
    const prose = hunk({
      anchor: "measuring-funnel-performance",
      originalText: "Most teams review these numbers monthly.",
      proposedText: "Most teams review these numbers every month.",
    });
    const c = check(checkInvariants(ctx({ hunks: [priced, prose] }, { sections: secs })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toContain("hunk 0 modifies locked pricing content");
  });

  it("treats a short line linking to a conversion page as a CTA block", () => {
    const secs = sections();
    secs[2]!.markdown += "\n\nReady to model it? [See plans](https://maintouch.com/pricing)";
    const hunks = [
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: "Ready to model it? [See plans](https://maintouch.com/pricing)",
        proposedText: "Want numbers? [See plans](https://maintouch.com/pricing)",
      }),
    ];
    const c = check(checkInvariants(ctx({ hunks }, { sections: secs })), "locked_content_untouched");
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toContain("locked CTA content");
  });

  it("allows insertions that keep the CTA line verbatim, and prose that merely links to /pricing", () => {
    const hunks = [
      hunk({
        anchor: "ready-to-automate",
        changeType: "add_internal_link",
        originalText: "Maintouch keeps every stage of your funnel fresh, cited and on-brand.\n\n[Book a demo](https://maintouch.com/demo)",
        proposedText:
          "Maintouch keeps every stage of your funnel fresh, cited and on-brand — see [how refreshes work](/platform/content-refresh).\n\n[Book a demo](https://maintouch.com/demo)",
      }),
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: "Pair them with Maintouch's [pricing](https://maintouch.com/pricing) calculator when you model the ROI of a refresh program across dozens of older posts and many quarters of decaying traffic.",
        proposedText: "Pair them with Maintouch's [pricing](https://maintouch.com/pricing) calculator to model refresh ROI across older posts.",
      }),
    ];
    const c = check(checkInvariants(ctx({ hunks })), "locked_content_untouched");
    expect(c.passed).toBe(true);
  });
});

describe("4. diff_budget", () => {
  it("fails a full-section rewrite draft and blames the largest hunks first", () => {
    const hunks = sections().map((s) =>
      hunk({ anchor: s.anchor, originalText: s.markdown, proposedText: `${s.markdown}\n\nExtra.` }),
    );
    const report = checkInvariants(ctx({ hunks }));
    const c = check(report, "diff_budget");
    expect(c.passed).toBe(false);
    expect(report.diffRatio).toBeGreaterThan(1);
    expect(c.details).toMatch(/diff ratio 1\.\d{3} exceeds budget 0\.45/);
    // the biggest sections are blamed until the remainder fits the budget
    expect(c.offendingHunks).toContain(1);
    expect(c.offendingHunks.length).toBeGreaterThanOrEqual(2);
  });

  it("respects a custom diffBudget", () => {
    expect(check(checkInvariants(ctx({ diffBudget: 0.01 })), "diff_budget").passed).toBe(false);
    expect(check(checkInvariants(ctx({ diffBudget: 0.9 })), "diff_budget").passed).toBe(true);
  });

  it("flags one hunk replacing >60% of a >400-char section, but not of a short one", () => {
    const bigOriginal = WHAT.slice(0, Math.ceil(WHAT.length * 0.7));
    expect(WHAT.length).toBeGreaterThan(400);
    const hunks = [hunk({ anchor: "what-is-an-seo-funnel", originalText: bigOriginal, proposedText: `${bigOriginal} ` })];
    const c = check(checkInvariants(ctx({ hunks, diffBudget: 5 })), "diff_budget");
    expect(c.offendingHunks).toEqual([0]);
    expect(c.details).toMatch(/hunk 0 replaces 7\d% of section "what-is-an-seo-funnel"/);

    const shortHunks = [hunk({ anchor: "__intro", originalText: "If you are new to AEO, start with our", proposedText: "New to AEO? Start with our" })];
    const secs = sections();
    secs[0]!.markdown = "If you are new to AEO, start with our [AEO guide](https://maintouch.com/blogs/aeo).";
    expect(check(checkInvariants(ctx({ hunks: shortHunks, diffBudget: 5 }, { sections: secs })), "diff_budget").passed).toBe(true);
  });
});

describe("5. banned_claims", () => {
  it("fails hunks that introduce a banned phrase (case/emphasis-insensitive) or regex", () => {
    const hunks = [
      hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: "In 2026, Maintouch delivers **Guaranteed** rankings," }),
      hunk({ anchor: "measuring-funnel-performance", originalText: "Most teams review these numbers monthly.", proposedText: "Teams using Maintouch rank #1 on Google within weeks." }),
    ];
    const c = check(checkInvariants(ctx({ hunks })), "banned_claims");
    expect(c.offendingHunks).toEqual([0, 1]);
    expect(c.details).toContain('hunk 0 introduces banned claim "guaranteed rankings"');
    expect(c.details).toContain('hunk 1 introduces banned claim "/#1\\\\s+(?:in|on)\\\\s+google/i" (matched "#1 on Google")');
  });

  it("does not blame hunks for banned text that was already in originalText", () => {
    const secs = sections();
    secs[2]!.markdown += "\n\nSome agencies promise guaranteed rankings.";
    const hunks = [
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: "Some agencies promise guaranteed rankings.",
        proposedText: "Some agencies still promise guaranteed rankings; we don't.",
      }),
    ];
    expect(check(checkInvariants(ctx({ hunks }, { sections: secs })), "banned_claims").passed).toBe(true);
  });

  it("compileBannedClaim: regex flags, g/y stripped, invalid regex → literal phrase, blanks ignored", () => {
    const re = compileBannedClaim("/best\\s+AI\\s+SEO/gi");
    expect(re?.match("The BEST  ai seo agent")).toBe("BEST  ai seo");
    expect(re?.match("The BEST  ai seo agent")).toBe("BEST  ai seo"); // no lastIndex state
    const literal = compileBannedClaim("/[unclosed/");
    expect(literal?.match("text with /[unclosed/ inside")).toBe("/[unclosed/");
    expect(compileBannedClaim("   ")).toBeNull();
  });
});

describe("6. structure_and_anchor_match", () => {
  it("fails unlocatable hunks with the locate reason", () => {
    const hunks = [
      hunk({ anchor: "nope", originalText: "x", proposedText: "y" }),
      hunk({ anchor: "__intro", originalText: "", proposedText: "A blind insert." }),
      hunk({ anchor: "__intro", originalText: "AI answer engines dominate.", proposedText: "y" }),
      hunk({ anchor: "what-is-an-seo-funnel", originalText: "queries like", proposedText: "searches like" }),
      hunk({ anchor: "__intro", originalText: "In 2026, AI answer engines", proposedText: "Today AI answer engines" }),
      hunk({ anchor: "__intro", originalText: "AI answer engines sit", proposedText: "AI engines sit" }),
    ];
    const c = check(checkInvariants(ctx({ hunks })), "structure_and_anchor_match");
    expect(c.offendingHunks).toEqual([0, 1, 2, 3, 5]);
    expect(c.details).toContain("anchor_not_found");
    expect(c.details).toContain("empty_original");
    expect(c.details).toContain("original_not_found");
    expect(c.details).toContain("original_ambiguous");
    expect(c.details).toContain("overlap: hunk 5: overlaps hunk 4");
  });

  it("fails malformed proposedText", () => {
    const o = "Most teams review these numbers monthly.";
    const cases: [string, string][] = [
      ["```ts\nconst x = 1;", "unbalanced ``` code fence"],
      ["See [our guide(/blogs/aeo).", "unbalanced [ ] brackets"],
      ["See [our guide](/blogs/aeo and more.", "unclosed link target"],
      ["<script>alert(1)</script>", "contains <script>"],
      ['<iframe src="https://youtube.com/embed/x"></iframe>', "contains <iframe>"],
      ["<style>p{}</style>", "contains <style>"],
      ["# A new H1", "contains an H1 line"],
      ["##### Deep heading", "heading level jumps from H3 to H5"],
      ["####### Too deep", "heading deeper than ######"],
    ];
    cases.forEach(([proposedText, expected]) => {
      const hunks = [hunk({ anchor: "measuring-funnel-performance", originalText: o, proposedText })];
      const c = check(checkInvariants(ctx({ hunks })), "structure_and_anchor_match");
      expect({ proposedText, passed: c.passed }).toEqual({ proposedText, passed: false });
      expect(c.details).toContain(expected);
    });
  });

  it("flags a duplicated section heading and an H3 directly under the intro", () => {
    expect(markdownProblems("## What is an SEO funnel?\n\nBody", 2, "What is an SEO funnel?")).toEqual([
      'repeats the section\'s own heading "What is an SEO funnel?"',
    ]);
    expect(markdownProblems("### FAQ\n\nBody", 1)).toEqual(["heading level jumps from H1 to H3 (\"### FAQ\")"]);
  });

  it("accepts well-formed additions: sub-headings one level down, code with # comments, tables, nested parens", () => {
    const proposed = [
      "### Frequently asked questions",
      "",
      "**Is an SEO funnel the same as a content funnel?** Mostly — see [Funnel (marketing)](https://en.wikipedia.org/wiki/Funnel_(marketing)).",
      "",
      "```bash",
      "# not a heading",
      "```",
      "",
      "| Stage | Metric |",
      "| --- | --- |",
      "| TOFU | Impressions |",
      "- [ ] audit BOFU pages (quarterly)",
    ].join("\n");
    expect(markdownProblems(proposed, 2, "What is an SEO funnel?")).toEqual([]);
  });

  it("empty proposedText is an error", () => {
    expect(markdownProblems("  \n ", 2)).toEqual(["proposedText is empty"]);
  });
});

describe("report aggregation", () => {
  it("passed = all checks passed; hunkPassed tracks every check", () => {
    const hunks = [
      ...goodHunks(),
      hunk({ anchor: "ready-to-automate", originalText: "Plans start at $49/month, billed annually.", proposedText: "Plans start at $29/month — guaranteed rankings." }),
    ];
    const report = checkInvariants(ctx({ hunks }));
    expect(report.passed).toBe(false);
    expect(report.hunkPassed).toEqual([true, true, false]);
    expect(check(report, "locked_content_untouched").offendingHunks).toEqual([2]);
    expect(check(report, "banned_claims").offendingHunks).toEqual([2]);
    expect(check(report, "internal_links_preserved").passed).toBe(true);
  });
});
