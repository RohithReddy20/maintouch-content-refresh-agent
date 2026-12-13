import { describe, expect, it } from "vitest";
import {
  containsVerbatim,
  extractHeadings,
  extractMarkdownLinks,
  foldPunctuation,
  isInternalUrl,
  maskMarkdownCode,
  normalizeForMatch,
  normalizeUrl,
  normalizeWhitespace,
  sha256Hex,
  stripMarkdown,
  tokenize,
  urlKey,
} from "./text.js";

const SITE = "https://maintouch.com";
const PAGE = "https://maintouch.com/blogs/what-is-an-seo-funnel";

describe("normalizeWhitespace / normalizeForMatch", () => {
  it("collapses all whitespace runs (incl. nbsp, tabs, newlines) and trims", () => {
    expect(normalizeWhitespace("  An SEO\n\nfunnel\t maps\u00a0content  ")).toBe("An SEO funnel maps content");
  });

  it("folds curly quotes, dashes, nbsp, ellipsis, zero-width chars and lowercases", () => {
    expect(normalizeForMatch("It’s “AEO” — Answer\u00a0Engine\u200b Optimization…")).toBe(
      `it's "aeo" - answer engine optimization...`,
    );
    expect(foldPunctuation("2024–2026")).toBe("2024-2026");
  });
});

describe("containsVerbatim", () => {
  it("rejects truncated numbers and checks later occurrences too", () => {
    expect(containsVerbatim("15 months free", "5 months free")).toBe(false);
    expect(containsVerbatim("Storage costs $15,000.", "Storage costs $15")).toBe(false);
    expect(containsVerbatim("Usage increased by 15%.", "Usage increased by 15")).toBe(false);
    expect(containsVerbatim("15 months free or 5 months free", "5 months free")).toBe(true);
  });

  const page = [
    "## What is an SEO funnel?",
    "",
    "An SEO funnel is a framework for organizing content by **search intent**. Read our [AEO guide](https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide) first.",
    "",
    "- **TOFU:** informational queries like “what is AEO”",
    "- **BOFU:** high-intent queries",
    "",
    "| Stage | Intent | Example content |",
    "| --- | --- | --- |",
    "| TOFU | Informational | Glossary posts |",
    "",
    "Maintouch integrates with HubSpot\\_CRM and Google Search Console.",
  ].join("\n");

  it("ignores emphasis, link targets and whitespace differences", () => {
    expect(containsVerbatim(page, "organizing content by search intent. Read our AEO guide first.")).toBe(true);
    expect(containsVerbatim(page, "An SEO  funnel is a\nframework")).toBe(true);
  });

  it("matches across heading/list markers, table pipes, escapes and curly quotes", () => {
    expect(containsVerbatim(page, "What is an SEO funnel? An SEO funnel is a framework")).toBe(true);
    expect(containsVerbatim(page, 'TOFU: informational queries like "what is AEO"')).toBe(true);
    expect(containsVerbatim(page, "TOFU Informational Glossary posts")).toBe(true);
    expect(containsVerbatim(page, "integrates with HubSpot_CRM and Google Search Console")).toBe(true);
  });

  it("is case-insensitive but rejects paraphrases and invented text", () => {
    expect(containsVerbatim(page, "AN SEO FUNNEL IS A FRAMEWORK")).toBe(true);
    expect(containsVerbatim(page, "An SEO funnel is a strategy for organizing content")).toBe(false);
    expect(containsVerbatim(page, "Maintouch integrates with Salesforce")).toBe(false);
  });

  it("never matches an empty or markup-only needle", () => {
    expect(containsVerbatim(page, "")).toBe(false);
    expect(containsVerbatim(page, "  ** __ ")).toBe(false);
  });
});

describe("stripMarkdown", () => {
  it("drops heading hashes, emphasis, link urls, list markers, table pipes and fences", () => {
    const md = [
      "## What is an *SEO* funnel? ##",
      "",
      "An **SEO funnel** maps content to buyer stages. See [the AEO guide](https://maintouch.com/blogs/aeo \"AEO\").",
      "",
      "- **TOFU:** informational",
      "1. Step one",
      "",
      "| Stage | Intent |",
      "| --- | :---: |",
      "| TOFU | Informational |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "> Quote with ![diagram](/img/funnel.png) and `code`",
    ].join("\n");
    expect(stripMarkdown(md)).toBe(
      [
        "What is an SEO funnel?",
        "",
        "An SEO funnel maps content to buyer stages. See the AEO guide.",
        "",
        "TOFU: informational",
        "Step one",
        "",
        "Stage Intent",
        "TOFU Informational",
        "",
        "const x = 1;",
        "",
        "Quote with diagram and code",
      ].join("\n"),
    );
  });

  it("keeps snake_case identifiers intact", () => {
    expect(stripMarkdown("Set utm_source and _italic_ text")).toBe("Set utm_source and italic text");
  });
});

describe("extractMarkdownLinks", () => {
  it("finds links in paragraphs, lists and tables, with titles and nested parens", () => {
    const md = [
      "Start with our [AEO guide](https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide).",
      "",
      "- [Mapping keywords](/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey \"Buyer journey\")",
      "- [**Track AI traffic**](<https://maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4>)",
      "",
      "| Tool | Link |",
      "| --- | --- |",
      "| GA4 | [GA4 docs](https://support.google.com/analytics/answer/9304153) |",
      "",
      "See [Funnel (marketing)](https://en.wikipedia.org/wiki/Funnel_(marketing)) and <https://maintouch.com/platform>.",
    ].join("\n");
    expect(extractMarkdownLinks(md)).toEqual([
      { text: "AEO guide", href: "https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide" },
      { text: "Mapping keywords", href: "/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey" },
      { text: "Track AI traffic", href: "https://maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4" },
      { text: "GA4 docs", href: "https://support.google.com/analytics/answer/9304153" },
      { text: "Funnel (marketing)", href: "https://en.wikipedia.org/wiki/Funnel_(marketing)" },
      { text: "https://maintouch.com/platform", href: "https://maintouch.com/platform" },
    ]);
  });

  it("ignores images, code, escaped brackets and reference-less brackets; unwraps linked images", () => {
    const md = [
      "![Funnel diagram](/images/funnel.png)",
      "[![Maintouch logo](/logo.svg)](https://maintouch.com/)",
      "`[not a link](https://x.com)`",
      "```",
      "[also not](https://y.com)",
      "```",
      "\\[escaped](https://z.com) and [just brackets] here",
    ].join("\n");
    expect(extractMarkdownLinks(md)).toEqual([{ text: "Maintouch logo", href: "https://maintouch.com/" }]);
  });
});

describe("normalizeUrl", () => {
  it("resolves relative links and canonicalizes", () => {
    expect(normalizeUrl("/blogs/what-is-an-seo-funnel/", SITE)).toBe("https://maintouch.com/blogs/what-is-an-seo-funnel");
    expect(normalizeUrl("../blogs/aeo#faq", PAGE)).toBe("https://maintouch.com/blogs/aeo");
    expect(normalizeUrl("//MAINTOUCH.com/Blogs/X", SITE)).toBe("https://maintouch.com/Blogs/X");
    expect(normalizeUrl("https://maintouch.com:443/", SITE)).toBe("https://maintouch.com/");
    expect(normalizeUrl("https://maintouch.com", SITE)).toBe("https://maintouch.com/");
  });

  it("strips tracking params but keeps meaningful ones", () => {
    expect(normalizeUrl("/blogs/aeo?utm_source=x&utm_medium=y&page=2&gclid=abc&ref=nav", SITE)).toBe(
      "https://maintouch.com/blogs/aeo?page=2",
    );
    expect(normalizeUrl("/blogs/aeo?utm_campaign=launch", SITE)).toBe("https://maintouch.com/blogs/aeo");
  });

  it("returns null for non-http schemes and garbage", () => {
    expect(normalizeUrl("mailto:hello@maintouch.com", SITE)).toBeNull();
    expect(normalizeUrl("tel:+15555550100", SITE)).toBeNull();
    expect(normalizeUrl("javascript:void(0)", SITE)).toBeNull();
    expect(normalizeUrl("", SITE)).toBeNull();
    expect(normalizeUrl("/relative", "")).toBeNull();
  });

  it("urlKey is www-insensitive", () => {
    expect(urlKey("https://www.maintouch.com/blogs/aeo/", SITE)).toBe(urlKey("/blogs/aeo", SITE));
  });
});

describe("isInternalUrl", () => {
  it("treats same host (www-insensitive) and relative URLs as internal", () => {
    expect(isInternalUrl("https://www.maintouch.com/blogs/aeo", SITE)).toBe(true);
    expect(isInternalUrl("/blogs/aeo", SITE)).toBe(true);
    expect(isInternalUrl("https://maintouch.com/blogs/aeo", "https://www.maintouch.com")).toBe(true);
  });

  it("treats other hosts, subdomains and non-http as external", () => {
    expect(isInternalUrl("https://semrush.com/blog", SITE)).toBe(false);
    expect(isInternalUrl("https://app.maintouch.com/login", SITE)).toBe(false);
    expect(isInternalUrl("https://maintouch.com.evil.io/", SITE)).toBe(false);
    expect(isInternalUrl("mailto:hi@maintouch.com", SITE)).toBe(false);
  });
});

describe("extractHeadings", () => {
  it("returns ATX headings with levels, stripping inline markdown and closing hashes; skips code", () => {
    const md = [
      "# What is an SEO funnel?",
      "Intro text #notaheading",
      "## Funnel stages, **explained** ##",
      "```md",
      "## Not a heading",
      "```",
      "### Measuring [AI-referred traffic](/blogs/ga4)",
      "#hashtag",
      "####### too deep",
    ].join("\n");
    expect(extractHeadings(md)).toEqual([
      { level: 1, text: "What is an SEO funnel?" },
      { level: 2, text: "Funnel stages, explained" },
      { level: 3, text: "Measuring AI-referred traffic" },
    ]);
  });
});

describe("tokenize", () => {
  it("preserves Indic vowel marks and meaningful single-character words", () => {
    expect(tokenize("कॉफी कैसे बनाएं")).toEqual(["कॉफी", "कैसे", "बनाएं"]);
    expect(tokenize("茶")).toEqual(["茶"]);
  });

  it("finds shared words in Chinese sentences rather than treating each sentence as a single token", () => {
    const question = tokenize("如何冲泡咖啡？");
    const title = tokenize("咖啡冲泡指南");
    expect(question).toContain("咖啡");
    expect(title).toContain("咖啡");
    expect(question.length).toBeGreaterThan(1);
  });

  it("lowercases, drops stopwords and single letters, singularizes", () => {
    expect(tokenize("What are the best AI SEO tools for B2B companies?")).toEqual([
      "best",
      "ai",
      "seo",
      "tool",
      "b2b",
      "company",
    ]);
    expect(tokenize("Maintouch's processes & searches")).toEqual(["maintouch", "process", "search"]);
    expect(tokenize("Mapping keywords to every stage of the buyer journey")).toEqual([
      "mapping",
      "keyword",
      "stage",
      "buyer",
      "journey",
    ]);
  });

  it("keeps words ending in -ss/-us/-is and numbers", () => {
    expect(tokenize("business status analysis in 2026 GA4")).toEqual(["business", "status", "analysis", "2026", "ga4"]);
  });
});

describe("maskMarkdownCode", () => {
  it("does not let a stray backtick mask links in later paragraphs", () => {
    const md = "Don`t skip this.\n\nRead the [AEO guide](/blogs/aeo).\n\nUse `code` here.";
    expect(extractMarkdownLinks(md)).toEqual([{ text: "AEO guide", href: "/blogs/aeo" }]);
  });

  it("preserves length while blanking code", () => {
    const md = "a `b` c\n```\nx\n```\nd";
    const masked = maskMarkdownCode(md);
    expect(masked).toHaveLength(md.length);
    expect(masked).toBe("a     c\n   \n \n   \nd");
  });
});

describe("sha256Hex (pure TS)", () => {
  it("matches FIPS 180-2 test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("handles block boundaries and a million-char input", () => {
    expect(sha256Hex("a".repeat(1_000_000))).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    // 55/56/64-byte boundaries must all produce distinct, stable digests
    const digests = [55, 56, 63, 64, 65].map((n) => sha256Hex("x".repeat(n)));
    expect(new Set(digests).size).toBe(5);
  });

  it("UTF-8 encodes multi-byte and astral characters (matches shasum)", () => {
    expect(sha256Hex("héllo wörld 🚀")).toBe("29f5f135dd75f37391cd6c2b4ba87ddb705b617cb5ad611074f79d1273910967");
    expect(sha256Hex("Maintouch — “AEO” café")).toBe("304172c679abc47fbe662f5a14882d6fd59fd67e884ad067a74ea4c03d5599a0");
  });
});
