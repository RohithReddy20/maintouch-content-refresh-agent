import { describe, expect, it } from "vitest";
import { AUTO_LOCKED_PATHS } from "@maintouch/shared/schemas";
import { classifyPath, detectLockedSections, isCtaBlock, lockForPath } from "./classify.js";

it.each(["/de/preise", "/es/precios", "/fr-CA/tarifs", "/pt-BR/pre%C3%A7os", "/de/impressum", "/es/contacto"])(
  "protects localized core pages during import (%s)", path => expect(lockForPath(path).locked).toBe(true),
);

describe("classifyPath", () => {
  it.each([
    ["/", "home"],
    ["/pricing", "pricing"],
    ["/pricing/", "pricing"],
    ["/privacy-policy", "legal"],
    ["/terms-of-service", "legal"],
    ["/contact", "contact"],
    ["/demo", "demo"],
    ["/about", "about"],
    ["/platform/content-refresh", "platform"],
    ["/solutions/saas", "solution"],
    ["/customers", "customer"],
    ["/customers/extend", "customer"],
    ["/integrations", "integration"],
    ["/integrations/sitecore", "integration"],
    ["/blogs/geo-vs-seo-difference-why-it-matters", "blog"],
    ["/blogs", "other"],
    ["/blog/first-post", "blog"],
    ["/articles/first-post", "blog"],
    ["/insights/first-post", "blog"],
    ["/2026/12/first-post", "blog"],
    ["/products/editor", "platform"],
    ["/features/automation", "platform"],
    ["/about-us", "about"],
    ["/privacy", "legal"],
    ["/legal/terms", "legal"],
    ["/contact-us", "contact"],
    ["/plans", "pricing"],
    ["/docs/getting-started", "resource"],
    ["/zh-Hant-TW/docs/getting-started", "resource"],
    ["/fr-CA/blog/cafe", "blog"],
    ["/en-GB/pricing", "pricing"],
    ["/integrations-guide", "other"],
    ["/resources/webhooks", "resource"],
    ["/resources", "other"],
    ["/research", "research"],
    ["/research/claude-search-index", "research"],
    ["/marketing-agents", "other"],
    ["/events", "other"],
  ] as const)("%s → %s", (path, type) => {
    expect(classifyPath(path)).toBe(type);
  });
});

describe("lockForPath", () => {
  it.each(["/plans", "/privacy", "/legal/terms", "/contact-us", "/request-demo", "/fr-CA/plans", "/en/privacy-policy"])("locks common core route %s", (path) => {
    expect(lockForPath(path).locked).toBe(true);
  });
  it("auto-locks every AUTO_LOCKED_PATHS entry with a reason", () => {
    for (const p of AUTO_LOCKED_PATHS) {
      const lock = lockForPath(p);
      expect(lock.locked).toBe(true);
      expect(lock.lockReason).toMatch(/^auto-locked/);
    }
  });

  it("locks terms/legal-looking slugs and nothing else", () => {
    expect(lockForPath("/resources/othership-demo-promo-terms").locked).toBe(true);
    expect(lockForPath("/blogs/geo-vs-seo").locked).toBe(false);
    expect(lockForPath("/platform/content-refresh")).toEqual({ locked: false, lockReason: null });
    expect(lockForPath("/blogs/terminology-guide").locked).toBe(false);
    expect(lockForPath("/blogs/seo-terms-and-definitions").locked).toBe(false);
    expect(lockForPath("/resources/alchemy-springs-demo-promo-terms").locked).toBe(true);
    expect(lockForPath("/solutions/privacy-first-analytics").locked).toBe(false);
  });
});

describe("detectLockedSections", () => {
  const s = (anchor: string, heading: string, markdown: string, level = 2) => ({ anchor, heading, markdown, level });

  it("locks pricing tables, legal disclaimers and CTA blocks on marketing pages", () => {
    const found = detectLockedSections(
      [
        s("plans", "Compare plans", "| Plan | Price |\n| --- | --- |\n| Pro | $149/month |"),
        s("starter", "Analytics & Visibility", "$149 /month (starting)\n\n[Start free trial](https://app.example.com/sign-up)"),
        s("disclaimer", "Disclaimer", "Results vary."),
        s("cta", "Win on search.", "[Book a demo](/demo)"),
        s("cta-form", "Stop content decay", "Refresh what matters.\n\nStart now"),
        s("feature", "Run on your terms", "Put agents on a schedule or keep a human in the loop with sign-off."),
        s("long", "How it works", "word ".repeat(120) + "[Book a demo](/demo)"),
      ],
      "platform",
    );
    expect(found).toEqual([
      { anchor: "plans", kind: "pricing_table" },
      { anchor: "starter", kind: "pricing_table" },
      { anchor: "disclaimer", kind: "legal_disclaimer" },
      { anchor: "cta", kind: "primary_cta" },
      { anchor: "cta-form", kind: "primary_cta" },
    ]);
  });

  it("is conservative on blog posts: pricing comparisons and inline demo mentions stay unlocked", () => {
    const found = detectLockedSections(
      [
        s("pricing", "Pricing", "| Tool | Price |\n| --- | --- |\n| A | $99/month |\n| B | $199/month |"),
        s("faq-1", "How long does it take?", "3 to 6 months minimum. [Book a demo](/demo) to learn more about AI search.", 3),
        s("terms", "Run on your terms", "Short text."),
        s("cta", "Ready to win AI search?", "Maintouch helps you get cited. [Book a demo](/demo)"),
        s("cta-bare", "Next steps", "[Book a demo](https://maintouch.com/demo)"),
        s("note", "Disclaimer", "This article is for informational purposes only."),
      ],
      "blog",
    );
    expect(found).toEqual([
      { anchor: "cta", kind: "primary_cta" },
      { anchor: "cta-bare", kind: "primary_cta" },
      { anchor: "note", kind: "legal_disclaimer" },
    ]);
  });

  it("isCtaBlock (strict) requires a conversion-route link", () => {
    expect(isCtaBlock({ heading: "Get started", markdown: "[Get started](https://example.org/blog)" })).toBe(false);
    expect(isCtaBlock({ heading: "Get started", markdown: "[Get started](/contact)" })).toBe(true);
  });
});
