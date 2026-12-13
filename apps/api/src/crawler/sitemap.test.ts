import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { fetchSitemapEntries, parseSitemap, toFetchableUrl } from "./sitemap.js";
import { PoliteFetcher } from "./fetcher.js";

describe("parseSitemap", () => {
  it("bounds cyclic sitemap indexes, ignores other origins and keeps healthy children", async () => {
    const requests: string[] = [];
    const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, fetchImpl: async (url) => {
      requests.push(url);
      if (url.endsWith("robots.txt")) return new Response(null, { status: 404 });
      if (url.endsWith("sitemap.xml")) return new Response(`<sitemapindex>
        <sitemap><loc>https://example.com/sitemap.xml</loc></sitemap>
        <sitemap><loc>https://other.example.com/foreign.xml</loc></sitemap>
        <sitemap><loc>https://example.com/broken.xml</loc></sitemap>
        <sitemap><loc>https://example.com/pages.xml</loc></sitemap></sitemapindex>`);
      if (url.endsWith("broken.xml")) return new Response(null, { status: 404 });
      return new Response(`<urlset><url><loc>https://example.com/about</loc></url><url><loc>https://example.com/blog/hello</loc></url></urlset>`);
    } });
    expect(await fetchSitemapEntries(fetcher, "https://example.com/sitemap.xml", { maxEntries: 1 })).toEqual([
      { loc: "https://example.com/about", lastmod: null },
    ]);
    expect(requests).toEqual(["https://example.com/robots.txt", "https://example.com/sitemap.xml", "https://example.com/broken.xml", "https://example.com/pages.xml"]);
  });
  it("parses a urlset with lastmod (entities decoded, whitespace trimmed)", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://maintouch.com</loc><lastmod>2026-12-04</lastmod><changefreq>weekly</changefreq></url>
  <url><loc>
    https://maintouch.com/blogs/a?x=1&amp;y=2
  </loc></url>
  <url><loc>https://maintouch.com/resources/Introducing Content Automation</loc><lastmod>not-a-date</lastmod></url>
</urlset>`;
    expect(parseSitemap(xml)).toEqual({
      kind: "urlset",
      sitemaps: [],
      urls: [
        { loc: "https://maintouch.com", lastmod: "2026-12-04T00:00:00.000Z" },
        { loc: "https://maintouch.com/blogs/a?x=1&y=2", lastmod: null },
        { loc: "https://maintouch.com/resources/Introducing Content Automation", lastmod: null },
      ],
    });
  });

  it("parses a sitemap index", () => {
    const xml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <sitemap><loc>https://example.com/sitemap-posts.xml</loc><lastmod>2026-01-02T03:04:05Z</lastmod></sitemap>
    </sitemapindex>`;
    const parsed = parseSitemap(xml);
    expect(parsed.kind).toBe("sitemapindex");
    expect(parsed.sitemaps).toEqual([{ loc: "https://example.com/sitemap-posts.xml", lastmod: "2026-01-02T03:04:05.000Z" }]);
  });

  it("returns unknown for non-sitemap documents", () => {
    expect(parseSitemap("<html><body>nope</body></html>").kind).toBe("unknown");
  });

  it("percent-encodes unsafe characters so sitemap locs are fetchable", () => {
    expect(toFetchableUrl("https://maintouch.com/resources/Introducing Content Automation")).toBe(
      "https://maintouch.com/resources/Introducing%20Content%20Automation",
    );
    expect(toFetchableUrl("not a url")).toBeNull();
  });
});


it("reads gzip sitemap downloads within the decoded document limit", async () => {
  const xml = "<urlset><url><loc>https://example.com/blog</loc></url></urlset>";
  const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, maxResponseBytes: 100,
    fetchImpl: async url => url.endsWith("/robots.txt") ? new Response(null, { status: 404 }) :
      new Response(new Uint8Array(gzipSync(url.endsWith("large.gz") ? xml.repeat(4) : xml))),
  });
  expect(await fetchSitemapEntries(fetcher, "https://example.com/sitemap.xml.gz")).toHaveLength(1);
  await expect(fetchSitemapEntries(fetcher, "https://example.com/large.gz")).rejects.toThrow(/exceeds 100 bytes/);
});
