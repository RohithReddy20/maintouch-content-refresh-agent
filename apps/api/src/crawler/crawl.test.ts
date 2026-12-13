import { describe, expect, it } from "vitest";
import { discoverPageLinks, selectCrawlUrls } from "./crawl.js";
import type { SitemapEntry } from "./sitemap.js";

const SITE = "https://maintouch.com";
const e = (path: string): SitemapEntry => ({ loc: `${SITE}${path}`, lastmod: "2026-12-04T00:00:00.000Z" });

const ENTRIES: SitemapEntry[] = [
  e(""),
  e("/blogs"),
  e("/pricing"),
  e("/integrations"),
  ...Array.from({ length: 30 }, (_, i) => e(`/integrations/tool-${i}`)),
  ...Array.from({ length: 5 }, (_, i) => e(`/blogs/post-${i}`)),
  ...Array.from({ length: 45 }, (_, i) => e(`/resources/r-${i}`)),
  e("/resources/Introducing Content Automation"),
  e("/platform/content-refresh"),
  e("/blogs/post-0/"), // duplicate after normalization
  { loc: "https://other.com/x", lastmod: null },
];

describe("selectCrawlUrls", () => {
  it("caps large sites while keeping core brand sources before unknown pages", () => {
    const entries = [...Array.from({ length: 400 }, (_, i) => e(`/unusual-page-${i}`)), e("/pricing"), e("/"), e("/about")];
    const result = selectCrawlUrls(entries, SITE, { maxPages: 5 });
    expect(result).toHaveLength(5);
    expect(result.slice(0, 3).map((p) => p.path)).toEqual(["/pricing", "/", "/about"]);
  });

  it("shares a full budget across docs and blogs after critical pages", () => {
    const entries = [e("/"), ...Array.from({ length: 400 }, (_, i) => e("/blog/a-" + i)),
      ...Array.from({ length: 200 }, (_, i) => e("/docs/b-" + i))];
    expect(selectCrawlUrls(entries, SITE).filter(p => p.pageType === "resource")).toHaveLength(124);
  });

  it("discovers navigation links removed from the article body, deduplicating normalized targets", () => {
    expect(discoverPageLinks('<nav><a href="/about/">About</a></nav><main><a href="/about#team">Team</a><a href="mailto:x@example.com">Email</a><a href="/blog/post">Post</a></main>', "https://example.com")).toEqual([
      "https://example.com/about", "https://example.com/blog/post",
    ]);
  });
  it("takes all core pages and blogs, 25 integrations, all resources within the limit", () => {
    const sel = selectCrawlUrls(ENTRIES, SITE);
    const count = (t: string) => sel.filter((s) => s.pageType === t).length;
    expect(sel.slice(0, 5).map((s) => s.path)).toEqual(["/", "/blogs", "/pricing", "/integrations", "/platform/content-refresh"]);
    expect(count("blog")).toBe(5);
    expect(count("integration")).toBe(26); // index + 25 details
    expect(count("resource")).toBe(46);
    expect(sel.some((s) => s.url.startsWith("https://other.com"))).toBe(false);
    expect(new Set(sel.map((s) => s.url)).size).toBe(sel.length);
    expect(sel[0]).toEqual({ url: "https://maintouch.com/", path: "/", pageType: "home", lastmod: "2026-12-04T00:00:00.000Z" });
  });

  it("deduplicates verified host aliases and skips attachments and credential-bearing URLs", () => {
    const entries = [e("/blog/story"), { loc: "https://www.maintouch.com/blog/story/", lastmod: null },
      e("/report.pdf"), e("/blog/diagram.svg"), { loc: "https://private@maintouch.com/page", lastmod: null }];
    expect(selectCrawlUrls(entries, SITE).map(row => row.path)).toEqual(["/blog/story"]);
  });

  it("respects caps, includeTypes and encodes unsafe URLs", () => {
    const sel = selectCrawlUrls(ENTRIES, SITE, { maxBlogs: 2, maxIntegrations: 0, maxResources: 50, includeTypes: ["blog", "resource"] });
    expect(sel.filter((s) => s.pageType === "blog")).toHaveLength(2);
    expect(sel.filter((s) => s.pageType === "resource")).toHaveLength(46);
    expect(sel.every((s) => s.pageType === "blog" || s.pageType === "resource")).toBe(true);
    expect(sel.map((s) => s.url)).toContain("https://maintouch.com/resources/Introducing%20Content%20Automation");
  });
});
