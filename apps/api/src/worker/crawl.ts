/**
 * Crawl jobs: a full polite sitemap crawl (crawlSite) or a targeted re-crawl of specific on-site URLs, using the
 * same robots-aware, rate-limited PoliteFetcher as the M1 crawl.
 */
import { and, eq } from "drizzle-orm";
import { normalizeUrl } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { pages, workspaces } from "../db/schema.js";
import { crawlSite, recordFetchFailure, storeParsedPage, type CrawlReport } from "../crawler/crawl.js";
import { isSameCrawlSite } from "../crawler/public-url.js";
import { PoliteFetcher } from "../crawler/fetcher.js";
import { parsePage } from "../crawler/parse.js";
import { isRetryable, NonRetryableError } from "../refresh/state-machine.js";

export interface CrawlJobResult {
  mode: "full" | "urls";
  /** Pages stored (fetched + parsed + upserted or unchanged). */
  pages: number;
  failed: { url: string; error: string }[];
  report: CrawlReport | null;
}

async function siteOriginOf(db: Db, workspaceId: string): Promise<string> {
  const [ws] = await db.select({ siteUrl: workspaces.siteUrl }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) throw new NonRetryableError(`workspace ${workspaceId} not found`);
  return new URL(ws.siteUrl).origin;
}

/**
 * Normalizes `urls` against the workspace site and refuses any off-site URL (the API must never turn into an
 * open fetch proxy). Returns de-duplicated absolute URLs.
 */
export async function validateCrawlUrls(db: Db, workspaceId: string, urls: string[]): Promise<string[]> {
  const origin = await siteOriginOf(db, workspaceId);
  const out: string[] = [];
  const bad: number[] = [];
  for (const [index, u] of urls.entries()) {
    const norm = normalizeUrl(u, origin);
    if (!norm || !isSameCrawlSite(u, origin)) bad.push(index + 1);
    else if (!out.includes(norm)) out.push(norm);
  }
  if (bad.length) throw new NonRetryableError(`Use on-site URLs without credentials on the configured port. Check URL entries ${bad.join(", ")}.`);
  return out;
}

/** Re-fetch + re-parse one on-site page (robots-respecting) and upsert it (+ a page_versions row if it changed). */
export async function recrawlUrl(db: Db, workspaceId: string, url: string, fetcher: PoliteFetcher): Promise<void> {
  const origin = await siteOriginOf(db, workspaceId);
  if (!isSameCrawlSite(url, origin)) throw new NonRetryableError("The selected URL is outside this workspace’s website.");
  const crawledAt = new Date();
  let status: number | null = null;
  try {
    const res = await fetcher.fetch(url);
    if (res.status !== 200) {
      status = res.status;
      const message = `recrawl of ${url} failed with HTTP ${status}`;
      if (status === 404 || status === 410) throw new NonRetryableError(message);
      throw new Error(message);
    }
    if (!/html/i.test(res.contentType)) throw new Error(`recrawl of ${url}: unexpected content-type ${res.contentType || "(none)"}`);
    const parsed = parsePage(res.body, url, origin, res.finalUrl);
    const [existing] = await db
      .select({ lastmod: pages.sitemapLastmod })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), eq(pages.url, parsed.url)));
    await storeParsedPage(db, workspaceId, parsed, {
      httpStatus: res.status,
      rawHtmlBytes: res.bytes,
      sitemapLastmod: existing?.lastmod?.toISOString() ?? null,
      crawledAt,
    });
  } catch (error) {
    await recordFetchFailure(db, workspaceId, url, crawledAt, status);
    throw error;
  }
}

/**
 * Executes one crawl job. Full crawls go through crawlSite (which also stamps workspaces.last_crawl_at); a URL list
 * re-crawls just those pages and leaves last_crawl_at alone, because that timestamp is the site-wide freshness
 * signal the health monitor reads. Per-URL failures are reported; only an all-failed URL batch throws. Retry only if a failure may be transient.
 */
export async function runCrawlJob(
  db: Db,
  workspaceId: string,
  opts: { urls?: string[]; fetcher: PoliteFetcher; log?: (msg: string) => void },
): Promise<CrawlJobResult> {
  const log = opts.log ?? (() => {});
  if (!opts.urls?.length) {
    const report = await crawlSite(db, workspaceId, { log, fetcher: opts.fetcher });
    const stored = report.upserted + report.unchanged;
    if (!stored) {
      const problem = report.failed[0];
      const reason = problem ? `${problem.url} (${problem.error})` :
        report.robotsSkipped.length ? "robots.txt disallows the discovered pages" : "no crawlable HTML pages were discovered";
      throw new Error(`Could not import any pages. ${reason}.`);
    }
    return { mode: "full", pages: stored, failed: report.failed, report };
  }
  const urls = await validateCrawlUrls(db, workspaceId, opts.urls);
  const failed: { url: string; error: string }[] = [];
  let stored = 0;
  let retryable = false;
  for (const url of urls) {
    try {
      await recrawlUrl(db, workspaceId, url, opts.fetcher);
      stored += 1;
      log(`recrawled ${url}`);
    } catch (err) {
      if (isRetryable(err)) retryable = true;
      failed.push({ url, error: err instanceof Error ? err.message : String(err) });
      log(`recrawl FAILED ${url}: ${failed.at(-1)?.error}`);
    }
  }
  if (stored === 0) {
    const message = `all ${urls.length} URL(s) failed to recrawl: ${failed.map((f) => `${f.url}: ${f.error}`).join("; ")}`;
    if (!retryable) throw new NonRetryableError(message);
    throw new Error(message);
  }
  return { mode: "urls", pages: stored, failed, report: null };
}
