import type { CrawlCoverage } from "./coverage.js";
import { and, eq, sql } from "drizzle-orm";
import * as cheerio from "cheerio";
import { normalizeUrl } from "@maintouch/shared";
import { PAGE_TYPES, type PageType, type ParsedPage } from "@maintouch/shared/schemas";
import type { Db } from "../db/client.js";
import { pages, pageVersions, workspaces } from "../db/schema.js";
import { classifyPath, routePath } from "./classify.js";
import { PoliteFetcher, RobotsDisallowedError } from "./fetcher.js";
import { isSameCrawlSite } from "./public-url.js";
import { documentBaseUrl, parsePage } from "./parse.js";
import { fetchSitemapEntries, toFetchableUrl, type SitemapEntry } from "./sitemap.js";

export interface CrawlOptions {
  /** Hard page cap for bounded first-time crawls (default 250). */
  maxPages?: number;
  /** Max blog posts (default: all). */
  maxBlogs?: number;
  /** Max integration detail pages (default 25; the /integrations index is always a core page). */
  maxIntegrations?: number;
  /** Max resource detail pages (default: all within the site limit). */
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
  coverage: CrawlCoverage;
  /** Page URLs selected from sitemaps or discovered links after robots filtering. */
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

/** Discovery includes navigation links; article parsing intentionally removes that furniture. */
export function discoverPageLinks(html: string, pageUrl: string): string[] {
  const $ = cheerio.load(html);
  const base = documentBaseUrl($, pageUrl);
  const links = new Set<string>();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    if (isSameCrawlSite(href, pageUrl)) {
      const url = normalizeUrl(href, base);
      if (url && isSameCrawlSite(url, pageUrl)) links.add(url);
    }
  });
  return [...links];
}

type SelectionOptions = Pick<CrawlOptions, "maxPages" | "maxBlogs" | "maxIntegrations" | "maxResources" | "includeTypes">;
type PageGroup = "core" | "blog" | "integration" | "resource";
const BINARY_OR_DATA_PATH = /\.(?:pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|svg|webp|avif|ico|zip|gz|tar|xml|json|css|js|map|woff2?|mp4|webm|mp3|wav)$/i;

function pageGroup(item: SelectedUrl): PageGroup {
  if (item.pageType === "integration" && routePath(item.path) !== "/integrations") return "integration";
  if (item.pageType === "blog" || item.pageType === "resource") return item.pageType;
  return "core";
}

function typeSlots(opts: SelectionOptions): Record<PageGroup, number> {
  return { core: Infinity, blog: opts.maxBlogs ?? Infinity, integration: opts.maxIntegrations ?? 25, resource: opts.maxResources ?? Infinity };
}

function crawlCandidate(loc: string, siteOrigin: string, lastmod: string | null, includeTypes?: PageType[]): SelectedUrl | undefined {
  const href = toFetchableUrl(loc);
  if (!href || !isSameCrawlSite(href, siteOrigin)) return;
  const url = normalizeUrl(href, siteOrigin);
  if (!url) return;
  const path = new URL(url).pathname;
  if (BINARY_OR_DATA_PATH.test(path)) return;
  const pageType = classifyPath(path);
  if (includeTypes && !includeTypes.includes(pageType)) return;
  return { url, path, pageType, lastmod };
}

/** The caller already verified the scheme, host alias and port against this workspace. */
function sameSitePath(url: string): string {
  const u = new URL(url);
  return u.pathname + u.search;
}

/** Preserve sitemap order inside each section and prioritize brand sources on oversized sites. */
function rankedCrawlCandidates(entries: SitemapEntry[], siteOrigin: string, opts: SelectionOptions): SelectedUrl[] {
  const seen = new Set<string>();
  const groups: Record<PageGroup, SelectedUrl[]> = { core: [], blog: [], integration: [], resource: [] };
  for (const entry of entries) {
    const item = crawlCandidate(entry.loc, siteOrigin, entry.lastmod, opts.includeTypes);
    if (!item) continue;
    const key = sameSitePath(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    groups[pageGroup(item)].push(item);
  }
  const critical = new Set<PageType>(["home", "about", "pricing", "platform", "solution"]);
  if (seen.size <= (opts.maxPages ?? 250)) return [...groups.core, ...groups.blog, ...groups.integration, ...groups.resource];
  const result = groups.core.filter(p => critical.has(p.pageType));
  // Give each editorial section a turn before an oversized list can exhaust the budget.
  const lists = [groups.blog, groups.resource, groups.core.filter(p => !critical.has(p.pageType)), groups.integration];
  for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) {
    for (const list of lists) if (list[i]) result.push(list[i]!);
  }
  return result;
}

/** Preview selection without making requests. In a live crawl disallowed pages consume no slots. */
export function selectCrawlUrls(entries: SitemapEntry[], siteOrigin: string, opts: SelectionOptions = {}): SelectedUrl[] {
  const remaining = typeSlots(opts);
  return rankedCrawlCandidates(entries, siteOrigin, opts)
    .filter(item => remaining[pageGroup(item)]-- > 0)
    .slice(0, opts.maxPages ?? 250);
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
/** A failed fetch invalidates evidence without replacing the last good text or its date.
 * An older request finishing late cannot undo a more recent successful read. */
export async function recordFetchFailure(db: Db, workspaceId: string, url: string, at: Date, status: number | null) {
  await db.update(pages).set({
    latestFetchFailure: { at: at.toISOString(), status }, updatedAt: sql`now()`,
  }).where(and(
    eq(pages.workspaceId, workspaceId), eq(pages.url, url),
    sql`${pages.lastCrawledAt} <= ${at.toISOString()}::timestamptz`,
    sql`(${pages.latestFetchFailure} is null or (${pages.latestFetchFailure}->>'at')::timestamptz <= ${at.toISOString()}::timestamptz)`,
  ));
}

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
      latestFetchFailure: null,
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
    // An onboarding crawl and a targeted refresh may discover the same URL concurrently.
    // Insert once, then serialize snapshot changes on the same row lock used by the publisher.
    const [inserted] = await tx
      .insert(pages)
      .values(values)
      .onConflictDoNothing({ target: [pages.workspaceId, pages.url] })
      .returning({ id: pages.id });
    let pageId: string;
    let previousHash: string | undefined;
    if (inserted) {
      pageId = inserted.id;
    } else {
      const [existing] = await tx
        .select({ id: pages.id, contentHash: pages.contentHash, lastCrawledAt: pages.lastCrawledAt, failure: pages.latestFetchFailure })
        .from(pages)
        .where(and(eq(pages.workspaceId, workspaceId), eq(pages.url, page.url)))
        .for("no key update");
      if (!existing) throw new Error(`Page was removed during crawl: ${page.url}`);
      pageId = existing.id;
      if (existing.lastCrawledAt > fetchMeta.crawledAt || (existing.failure && Date.parse(existing.failure.at) > fetchMeta.crawledAt.getTime())) {
        return { pageId, outcome: "unchanged" as const, version: null };
      }
      previousHash = existing.contentHash;
      const { workspaceId: _ws, url: _url, ...updatable } = values;
      await tx.update(pages).set({ ...updatable, updatedAt: sql`now()` }).where(eq(pages.id, pageId));
    }

    const [{ maxVersion } = { maxVersion: 0 }] = await tx
      .select({ maxVersion: sql<number>`coalesce(max(${pageVersions.version}), 0)::int` })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, pageId));
    const changed = previousHash !== page.contentHash || maxVersion === 0;
    if (!changed) return { pageId, outcome: "unchanged" as const, version: null };

    const version = maxVersion + 1;
    await tx.insert(pageVersions).values({
      pageId,
      version,
      markdown: page.markdown,
      contentHash: page.contentHash,
      source: "crawl",
    });
    return { pageId, outcome: inserted ? ("new" as const) : ("changed" as const), version };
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

  const coverage: CrawlCoverage = {
    startedAt: new Date(started).toISOString(), discovered: 0, stored: 0, failed: 0, blocked: 0, omitted: 0, issues: [],
  };
  const report: CrawlReport = {
    coverage,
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

  let entries: SitemapEntry[] = [];
  try { entries = await fetchSitemapEntries(fetcher, ws.sitemapUrl, { log }); }
  catch (err) { log(`sitemap unavailable: ${err instanceof Error ? err.message : String(err)}; trying site discovery`); }
  if (!entries.length) {
    const robots = await fetcher.loadRobots(siteOrigin);
    for (const declared of (robots?.sitemaps ?? []).slice(0, 5)) {
      if (!isSameCrawlSite(declared, siteOrigin)) continue;
      const sitemap = new URL(declared, siteOrigin).href;
      if (sitemap === ws.sitemapUrl) continue;
      try { entries.push(...await fetchSitemapEntries(fetcher, sitemap, { log })); }
      catch (err) { log(`declared sitemap unavailable: ${err instanceof Error ? err.message : String(err)}`); }
      if (entries.length) break;
    }
  }

  // Home is the main source of brand context, even when a sitemap lists only articles.
  const home = `${siteOrigin}/`;
  if (!entries.some(entry => crawlCandidate(entry.loc, siteOrigin, null)?.url === home)) {
    entries.unshift({ loc: home, lastmod: null });
  }
  const maxPages = opts.maxPages ?? 250;
  const remaining = typeSlots(opts);
  const selected: SelectedUrl[] = [];
  const seen = new Set<string>();
  async function consider(item: SelectedUrl): Promise<void> {
    const group = pageGroup(item);
    const key = sameSitePath(item.url);
    if (seen.has(key)) return;
    seen.add(key);
    coverage.discovered++;
    if (remaining[group] <= 0 || selected.length >= maxPages) {
      coverage.omitted++;
      if (coverage.issues.length < 25) coverage.issues.push({ url: item.url, reason: "Crawl limit" });
      return;
    }
    if (await fetcher.isAllowed(item.url)) {
      selected.push(item);
      remaining[group]--;
    } else report.robotsSkipped.push(item.url);
  }

  const candidates = rankedCrawlCandidates(entries, siteOrigin, opts);
  // A supplied article is a seed, not evidence that a sitemap exists. Keep link discovery on.
  const seed = ws.startUrl && crawlCandidate(ws.startUrl, siteOrigin, null, opts.includeTypes);
  if (seed) await consider(seed);
  for (const item of candidates) {
    await consider(item);
  }
  const discoverLinks = !selected.some(item => sameSitePath(item.url) !== "/" && (!seed || item.url !== seed.url));
  async function discoverFrom(html: string, finalUrl: string): Promise<void> {
    for (const link of discoverPageLinks(html, finalUrl)) {
      const item = crawlCandidate(link, siteOrigin, null, opts.includeTypes);
      if (item) await consider(item);
    }
  }
  // A filtered --types crawl can still use home as a navigation seed without storing that page.
  if (discoverLinks && !selected.length && maxPages > 0 && opts.includeTypes && !opts.includeTypes.includes("home")) {
    try {
      const res = await fetcher.fetch(home);
      if (res.ok && /html/i.test(res.contentType)) await discoverFrom(res.body, res.finalUrl);
    } catch (err) {
      log(`homepage discovery unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  report.selected = selected.length;
  log(`sitemap: ${entries.length} entries → ${selected.length} selected (${report.robotsSkipped.length} disallowed by robots.txt)`);

  for (const [i, item] of selected.entries()) {
    const tag = `[${i + 1}/${selected.length}] ${item.pageType} ${item.url}`;
    const crawledAt = new Date();
    let storedPage = false;
    try {
      const res = await fetcher.fetch(item.url);
      if (res.status !== 200) {
        await recordFetchFailure(db, workspaceId, item.url, crawledAt, res.status);
        report.failed.push({ url: item.url, error: `HTTP ${res.status}` });
        log(`${tag} → HTTP ${res.status} (failed)`);
        continue;
      }
      if (!/html/i.test(res.contentType)) {
        await recordFetchFailure(db, workspaceId, item.url, crawledAt, null);
        report.failed.push({ url: item.url, error: `unexpected content-type ${res.contentType || "(none)"}` });
        continue;
      }
      report.fetched += 1;
      if (normalizeUrl(res.finalUrl, siteOrigin) !== item.url) log(`${tag} redirected to ${res.finalUrl}`);
      const parsed = parsePage(res.body, item.url, siteOrigin, res.finalUrl);
      const stored = await storeParsedPage(db, workspaceId, parsed, {
        httpStatus: res.status,
        rawHtmlBytes: res.bytes,
        sitemapLastmod: item.lastmod,
        crawledAt,
      });
      storedPage = true;
      if (stored.outcome === "unchanged") report.unchanged += 1;
      else report.upserted += 1;
      report.byType[parsed.pageType] += 1;
      if (parsed.locked) report.lockedPaths.push(parsed.path);
      // Bounded breadth-first discovery makes sites without XML sitemaps usable too.
      if (discoverLinks && selected.length < maxPages) {
        seen.add(sameSitePath(normalizeUrl(res.finalUrl, siteOrigin) ?? item.url));
        await discoverFrom(res.body, res.finalUrl);
        report.selected = selected.length;
      }
      log(
        `${tag} → ${res.status} ${Math.round(res.bytes / 1024)}KB, ${parsed.sections.length} sections, ${parsed.wordCount} words, ${stored.outcome}${parsed.locked ? " [locked]" : ""}`,
      );
    } catch (err) {
      if (!storedPage) await recordFetchFailure(db, workspaceId, item.url, crawledAt, null);
      const msg = err instanceof RobotsDisallowedError ? "disallowed by robots.txt" : err instanceof Error ? err.message : String(err);
      report.failed.push({ url: item.url, error: msg });
      log(`${tag} → FAILED: ${msg}`);
    }
  }

  coverage.stored = report.upserted + report.unchanged;
  coverage.failed = report.failed.length;
  coverage.blocked = report.robotsSkipped.length;
  coverage.issues = [
    ...report.failed.slice(0, 25).map(f => ({ url: f.url, reason: f.error.slice(0, 180) })),
    ...report.robotsSkipped.slice(0, 25).map(url => ({ url, reason: "Blocked by robots.txt" })),
    ...coverage.issues,
  ].map(issue => ({ ...issue, url: issue.url.slice(0, 500) }));
  await db.update(workspaces).set({
    crawlCoverage: coverage, ...(coverage.stored ? { lastCrawlAt: new Date() } : {}), updatedAt: sql`now()`,
  }).where(eq(workspaces.id, workspaceId));
  report.durationMs = Date.now() - started;
  return report;
}
