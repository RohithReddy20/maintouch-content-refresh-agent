import { and, eq, sql } from "drizzle-orm";
import { isInternalUrl, normalizeUrl } from "@maintouch/shared";
import { PAGE_TYPES, type PageType, type ParsedPage } from "@maintouch/shared/schemas";
import type { Db } from "../db/client.js";
import { pages, pageVersions, workspaces } from "../db/schema.js";
import { classifyPath } from "./classify.js";
import { PoliteFetcher, RobotsDisallowedError } from "./fetcher.js";
import { parsePage } from "./parse.js";
import { fetchSitemapEntries, toFetchableUrl, type SitemapEntry } from "./sitemap.js";

export interface CrawlOptions {
  /** Max blog posts (default: all). */
  maxBlogs?: number;
  /** Max integration detail pages (default 25; the /integrations index is always a core page). */
  maxIntegrations?: number;
  /** Max resource detail pages (default 40). */
  maxResources?: number;
  /** Restrict the crawl to these page types. */
  includeTypes?: PageType[];
  log?: (msg: string) => void;
  /** Injected fetcher (tests); defaults to a new PoliteFetcher. */
  fetcher?: PoliteFetcher;
}

export interface CrawlFailure {
  url: string;
  error: string;
}

export interface CrawlReport {
  /** URLs selected from the sitemap (after robots filtering). */
  selected: number;
  /** Pages fetched with HTTP 200 HTML. */
  fetched: number;
  /** New pages + pages whose content hash changed (each got a page_versions row). */
  upserted: number;
  /** Pages re-crawled with an identical content hash. */
  unchanged: number;
  failed: CrawlFailure[];
  /** Successfully stored pages by type. */
  byType: Record<PageType, number>;
  /** Paths of stored pages that are page-level locked. */
  lockedPaths: string[];
  /** Sitemap URLs skipped because robots.txt disallows them. */
  robotsSkipped: string[];
  durationMs: number;
}

export interface SelectedUrl {
  url: string;
  path: string;
  pageType: PageType;
  lastmod: string | null;
}

/**
 * Choose what to crawl from sitemap entries:
 * all core/product pages (everything except blog/integration/resource detail pages), all blog posts
 * (up to maxBlogs), up to maxIntegrations integration detail pages and up to maxResources resources,
 * in sitemap order. Off-site and duplicate URLs are dropped.
 */
export function selectCrawlUrls(
  entries: SitemapEntry[],
  siteOrigin: string,
  opts: Pick<CrawlOptions, "maxBlogs" | "maxIntegrations" | "maxResources" | "includeTypes"> = {},
): SelectedUrl[] {
  const maxBlogs = opts.maxBlogs ?? Number.POSITIVE_INFINITY;
  const maxIntegrations = opts.maxIntegrations ?? 25;
  const maxResources = opts.maxResources ?? 40;
  const include = opts.includeTypes ? new Set(opts.includeTypes) : null;

  const seen = new Set<string>();
  const core: SelectedUrl[] = [];
  const blogs: SelectedUrl[] = [];
  const integrations: SelectedUrl[] = [];
  const resources: SelectedUrl[] = [];
  for (const e of entries) {
    const href = toFetchableUrl(e.loc);
    const url = href ? normalizeUrl(href, siteOrigin) : null;
    if (!url || !isInternalUrl(url, siteOrigin) || seen.has(url)) continue;
    seen.add(url);
    const path = new URL(url).pathname || "/";
    const pageType = classifyPath(path);
    if (include && !include.has(pageType)) continue;
    const item: SelectedUrl = { url, path, pageType, lastmod: e.lastmod };
    if (pageType === "blog") blogs.push(item);
    else if (pageType === "integration" && path !== "/integrations") integrations.push(item);
    else if (pageType === "resource") resources.push(item);
    else core.push(item);
  }
  return [
    ...core,
    ...blogs.slice(0, maxBlogs),
    ...integrations.slice(0, maxIntegrations),
    ...resources.slice(0, maxResources),
  ];
}

function emptyByType(): Record<PageType, number> {
  return Object.fromEntries(PAGE_TYPES.map((t) => [t, 0])) as Record<PageType, number>;
}

function toDate(iso: string | null): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

type StoreOutcome = "new" | "changed" | "unchanged";

/** Upsert one parsed page and append a page_versions row when it is new or its content hash changed. */
export async function storeParsedPage(
  db: Db,
  workspaceId: string,
  page: ParsedPage,
  fetchMeta: { httpStatus: number; rawHtmlBytes: number; sitemapLastmod: string | null; crawledAt: Date },
): Promise<{ pageId: string; outcome: StoreOutcome; version: number | null }> {
  return db.transaction(async (tx) => {
    const values = {
      workspaceId,
      url: page.url,
      path: page.path,
      pageType: page.pageType,
      title: page.title,
      h1: page.h1,
      metaDescription: page.metaDescription,
      canonicalUrl: page.canonicalUrl,
      publishedAt: toDate(page.publishedAt),
      modifiedAt: toDate(page.modifiedAt),
      sitemapLastmod: toDate(fetchMeta.sitemapLastmod),
      httpStatus: fetchMeta.httpStatus,
      contentHash: page.contentHash,
      wordCount: page.wordCount,
      markdown: page.markdown,
      sections: page.sections,
      internalLinks: page.internalLinks,
      externalLinks: page.externalLinks,
      locked: page.locked,
      lockReason: page.lockReason,
      lockedSections: page.lockedSections,
      rawHtmlBytes: fetchMeta.rawHtmlBytes,
      lastCrawledAt: fetchMeta.crawledAt,
    };
    const [existing] = await tx
      .select({ id: pages.id, contentHash: pages.contentHash })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), eq(pages.url, page.url)))
      .limit(1);

    let pageId: string;
    if (!existing) {
      const [row] = await tx.insert(pages).values(values).returning({ id: pages.id });
      if (!row) throw new Error(`insert pages returned no row for ${page.url}`);
      pageId = row.id;
    } else {
      pageId = existing.id;
      const { workspaceId: _ws, url: _url, ...updatable } = values;
      await tx
        .update(pages)
        .set({ ...updatable, updatedAt: sql`now()` })
        .where(eq(pages.id, pageId));
    }

    const [{ maxVersion } = { maxVersion: 0 }] = await tx
      .select({ maxVersion: sql<number>`coalesce(max(${pageVersions.version}), 0)::int` })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, pageId));
    const changed = !existing || existing.contentHash !== page.contentHash || maxVersion === 0;
    if (!changed) return { pageId, outcome: "unchanged" as const, version: null };

    const version = maxVersion + 1;
    await tx.insert(pageVersions).values({
      pageId,
      version,
      markdown: page.markdown,
      contentHash: page.contentHash,
      source: "crawl",
    });
    return { pageId, outcome: existing ? ("changed" as const) : ("new" as const), version };
  });
}

/**
 * Crawl the workspace's site: sitemap → URL selection → polite sequential fetch → parse → upsert.
 * Per-page failures are recorded in the report and never abort the crawl.
 */
export async function crawlSite(db: Db, workspaceId: string, opts: CrawlOptions = {}): Promise<CrawlReport> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!ws) throw new Error(`crawlSite: workspace ${workspaceId} not found`);
  const siteOrigin = new URL(ws.siteUrl).origin;
  const fetcher = opts.fetcher ?? new PoliteFetcher({ log });

  const report: CrawlReport = {
    selected: 0,
    fetched: 0,
    upserted: 0,
    unchanged: 0,
    failed: [],
    byType: emptyByType(),
    lockedPaths: [],
    robotsSkipped: [],
    durationMs: 0,
  };

  const entries = await fetchSitemapEntries(fetcher, ws.sitemapUrl, { log });
  const candidates = selectCrawlUrls(entries, siteOrigin, opts);
  const selected: SelectedUrl[] = [];
  for (const c of candidates) {
    if (await fetcher.isAllowed(c.url)) selected.push(c);
    else report.robotsSkipped.push(c.url);
  }
  report.selected = selected.length;
  log(
    `sitemap: ${entries.length} entries → ${selected.length} selected (${report.robotsSkipped.length} disallowed by robots.txt)`,
  );

  for (const [i, item] of selected.entries()) {
    const tag = `[${i + 1}/${selected.length}] ${item.pageType} ${item.url}`;
    try {
      const res = await fetcher.fetch(item.url);
      if (res.status !== 200) {
        report.failed.push({ url: item.url, error: `HTTP ${res.status}` });
        log(`${tag} → HTTP ${res.status} (failed)`);
        continue;
      }
      if (!/html/i.test(res.contentType)) {
        report.failed.push({ url: item.url, error: `unexpected content-type ${res.contentType || "(none)"}` });
        continue;
      }
      report.fetched += 1;
      if (normalizeUrl(res.finalUrl, siteOrigin) !== item.url) log(`${tag} redirected to ${res.finalUrl}`);
      const parsed = parsePage(res.body, item.url, siteOrigin);
      const stored = await storeParsedPage(db, workspaceId, parsed, {
        httpStatus: res.status,
        rawHtmlBytes: res.bytes,
        sitemapLastmod: item.lastmod,
        crawledAt: new Date(),
      });
      if (stored.outcome === "unchanged") report.unchanged += 1;
      else report.upserted += 1;
      report.byType[parsed.pageType] += 1;
      if (parsed.locked) report.lockedPaths.push(parsed.path);
      log(
        `${tag} → ${res.status} ${Math.round(res.bytes / 1024)}KB, ${parsed.sections.length} sections, ${parsed.wordCount} words, ${stored.outcome}${parsed.locked ? " [locked]" : ""}`,
      );
    } catch (err) {
      const msg = err instanceof RobotsDisallowedError ? "disallowed by robots.txt" : err instanceof Error ? err.message : String(err);
      report.failed.push({ url: item.url, error: msg });
      log(`${tag} → FAILED: ${msg}`);
    }
  }

  await db.update(workspaces).set({ lastCrawlAt: new Date(), updatedAt: sql`now()` }).where(eq(workspaces.id, workspaceId));
  report.durationMs = Date.now() - started;
  return report;
}
