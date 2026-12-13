import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { pages, pageVersions, workspaces } from "../db/schema.js";
import { crawlSite, storeParsedPage } from "./crawl.js";
import { parsePage } from "./parse.js";
import { PoliteFetcher } from "./fetcher.js";

const db = getDb();
afterAll(() => closeDb());

describe("website discovery without a sitemap", () => {
  it("discovers navigation and article links, respects robots, caps the crawl and stores generic page types", async () => {
    const site = `https://discovery-${randomUUID()}.example.com`;
    const [workspace] = await db.insert(workspaces).values({ name: "Independent site", siteUrl: site, sitemapUrl: `${site}/sitemap.xml` }).returning();
    const requests: string[] = [];
    const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, fetchImpl: async (url) => {
      requests.push(url);
      const path = new URL(url).pathname;
      if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /private\n");
      if (path === "/sitemap.xml") return new Response("Not found", { status: 404 });
      const html = path === "/" ? '<nav><a href="/about-us">About</a><a href="/blog/story">Story</a><a href="/private">Private</a><a href="https://foreign.example.com">Other</a><a href="/file.pdf">PDF</a><a href="/extra">Extra</a></nav><main><h1>Independent business</h1><p>Our tools help local businesses.</p></main>' : `<main><h1>${path}</h1><p>Real content for this page.</p></main>`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    } });
    try {
      const report = await crawlSite(db, workspace!.id, { fetcher, maxPages: 3 });
      expect(report.fetched).toBe(3);
      expect(report.upserted).toBe(3);
      const stored = await db.select({ path: pages.path, type: pages.pageType }).from(pages).where(eq(pages.workspaceId, workspace!.id));
      expect(stored).toEqual(expect.arrayContaining([
        { path: "/", type: "home" }, { path: "/about-us", type: "about" }, { path: "/blog/story", type: "blog" },
      ]));
      expect(requests.some((url) => /private|foreign|file\.pdf|extra/.test(url))).toBe(false);
      const [updated] = await db.select().from(workspaces).where(eq(workspaces.id, workspace!.id));
      expect(updated!.lastCrawlAt).not.toBeNull();
      expect(updated!.crawlCoverage).toMatchObject({ discovered: 5, stored: 3, omitted: 2, failed: 0 });
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, workspace!.id));
    }
  });
});

it("keeps a single page and version for concurrent identical crawls, and preserves a newer snapshot", async () => {
  const site = `https://snapshot-${randomUUID()}.example.com`;
  const [workspace] = await db.insert(workspaces).values({ name: "Snapshot fixture", siteUrl: site, sitemapUrl: site + "/sitemap.xml" }).returning();
  const page = parsePage("<main><h1>Original</h1><p>Article text.</p></main>", site + "/notes", site);
  const newer = parsePage("<main><h1>Newer</h1><p>Updated article text.</p></main>", site + "/notes", site);
  const meta = { httpStatus: 200, rawHtmlBytes: 65, sitemapLastmod: null, crawledAt: new Date("2025-10-02") };
  try {
    const writes = await Promise.all(Array.from({ length: 3 }, () => storeParsedPage(db, workspace!.id, page, meta)));
    expect(writes.map(r => r.outcome).sort()).toEqual(["new", "unchanged", "unchanged"]);
    const now = { ...meta, crawledAt: new Date("2025-10-03") };
    expect((await storeParsedPage(db, workspace!.id, newer, now)).version).toBe(2);
    await storeParsedPage(db, workspace!.id, page, meta);
    const [actual] = await db.select().from(pages).where(eq(pages.id, writes[0]!.pageId));
    expect(actual!.contentHash).toBe(newer.contentHash);
    expect((await db.select().from(pageVersions).where(eq(pageVersions.pageId, writes[0]!.pageId)))).toHaveLength(2);
  } finally {
    await db.delete(workspaces).where(eq(workspaces.id, workspace!.id));
  }
});

it("uses a relative robots sitemap and fills the blog cap with allowed HTML pages", async () => {
  const site = `https://budget-${randomUUID()}.example.com`;
  const [workspace] = await db.insert(workspaces).values({ name: "Blog cap fixture", siteUrl: site, sitemapUrl: site + "/sitemap.xml" }).returning();
  const paths: string[] = [];
  const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, fetchImpl: async url => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /blog/draft\nSitemap: /map.xml");
    if (path === "/sitemap.xml") return new Response(null, { status: 404 });
    if (path === "/map.xml") {
      const urls = ["/blog/draft", "/blog/handout.pdf", "/blog/published"];
      return new Response("<urlset>" + urls.map(path => `<url><loc>${site}${path}</loc></url>`).join("") + "</urlset>");
    }
    return new Response("<main><h1>Published</h1><p>Story detail.</p></main>", { headers: { "content-type": "text/html" } });
  } });
  try {
    const report = await crawlSite(db, workspace!.id, { fetcher, maxBlogs: 1, maxPages: 2 });
    expect(report.byType).toMatchObject({ home: 1, blog: 1 });
    expect(report.robotsSkipped).toEqual([site + "/blog/draft"]);
    expect(paths).toContain("/blog/published");
    expect(paths).not.toContain("/blog/handout.pdf");
  } finally {
    await db.delete(workspaces).where(eq(workspaces.id, workspace!.id));
  }
});

it("uses homepage navigation to discover filtered types when a sitemap has no eligible pages", async () => {
  const site = `https://filtered-${randomUUID()}.example.com`;
  const [workspace] = await db.insert(workspaces).values({ name: "Filtered fixture", siteUrl: site, sitemapUrl: site + "/sitemap.xml" }).returning();
  const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, fetchImpl: async url => {
    const path = new URL(url).pathname;
    if (path === "/robots.txt") return new Response(null, { status: 404 });
    if (path === "/sitemap.xml") return new Response(`<urlset><url><loc>${site}/slides.pdf</loc></url></urlset>`);
    const html = path === "/" ? '<nav><a href="/integrations">Partners</a><a href="/integrations/mailing">Mailing</a></nav>' : "<h1>Partner page</h1>";
    return new Response(html, { headers: { "content-type": "text/html" } });
  } });
  try {
    const report = await crawlSite(db, workspace!.id, { fetcher, maxIntegrations: 1, maxPages: 2, includeTypes: ["integration"] });
    expect(report).toMatchObject({ fetched: 2, upserted: 2, byType: { home: 0, integration: 2 } });
    const found = await db.select({ path: pages.path }).from(pages).where(eq(pages.workspaceId, workspace!.id));
    expect(found.map(row => row.path).sort()).toEqual(["/integrations", "/integrations/mailing"]);
  } finally {
    await db.delete(workspaces).where(eq(workspaces.id, workspace!.id));
  }
});
