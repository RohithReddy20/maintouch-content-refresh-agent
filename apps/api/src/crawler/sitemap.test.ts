import { describe, expect, it } from "vitest";
import { parseSitemap, toFetchableUrl } from "./sitemap.js";

describe("parseSitemap", () => {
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
