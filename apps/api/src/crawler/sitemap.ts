import { isSameCrawlSite } from "./public-url.js";
import * as cheerio from "cheerio";
import type { PoliteFetcher } from "./fetcher.js";

export interface SitemapEntry {
  /** URL exactly as listed (entities decoded, trimmed). */
  loc: string;
  /** ISO string, or null when absent/unparseable. */
  lastmod: string | null;
}

export interface ParsedSitemap {
  kind: "urlset" | "sitemapindex" | "unknown";
  urls: SitemapEntry[];
  /** Child sitemaps (sitemap index files only). */
  sitemaps: SitemapEntry[];
}

function toIso(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Parse a sitemap.xml (urlset) or sitemap index document. */
export function parseSitemap(xml: string): ParsedSitemap {
  const $ = cheerio.load(xml, { xml: true });
  const read = (sel: string): SitemapEntry[] =>
    $(sel)
      .toArray()
      .map((el) => {
        const node = $(el);
        return {
          loc: node.children("loc").first().text().trim(),
          lastmod: toIso(node.children("lastmod").first().text()),
        };
      })
      .filter((e) => e.loc.length > 0);

  if ($("sitemapindex").length > 0) return { kind: "sitemapindex", urls: [], sitemaps: read("sitemapindex > sitemap") };
  if ($("urlset").length > 0) return { kind: "urlset", urls: read("urlset > url"), sitemaps: [] };
  return { kind: "unknown", urls: [], sitemaps: [] };
}

/** Make a sitemap <loc> fetchable: percent-encode spaces & other unsafe chars via WHATWG URL. */
export function toFetchableUrl(loc: string): string | null {
  try {
    return new URL(loc.trim()).href;
  } catch {
    return null;
  }
}

/**
 * Fetch a sitemap (following sitemap indexes up to `maxDepth` levels) and return all URL entries,
 * de-duplicated by loc, in document order.
 */
export async function fetchSitemapEntries(
  fetcher: PoliteFetcher,
  sitemapUrl: string,
  opts: { maxDepth?: number; maxSitemaps?: number; maxEntries?: number; log?: (msg: string) => void } = {},
): Promise<SitemapEntry[]> {
  const maxDepth = opts.maxDepth ?? 2;
  const seen = new Set<string>();
  const visited = new Set<string>();
  const maxSitemaps = opts.maxSitemaps ?? 30;
  const maxEntries = opts.maxEntries ?? 10_000;
  const out: SitemapEntry[] = [];
  const visit = async (url: string, depth: number): Promise<void> => {
    if (visited.has(url) || visited.size >= maxSitemaps || out.length >= maxEntries) return;
    visited.add(url);
    const res = await fetcher.fetch(url);
    if (!res.ok) throw new Error(`sitemap ${url} returned HTTP ${res.status}`);
    const parsed = parseSitemap(res.body);
    opts.log?.(`sitemap ${url}: ${parsed.kind} (${parsed.urls.length} urls, ${parsed.sitemaps.length} children)`);
    for (const u of parsed.urls) {
      if (out.length >= maxEntries) break;
      if (seen.has(u.loc)) continue;
      seen.add(u.loc);
      out.push(u);
    }
    if (depth < maxDepth) {
      for (const child of parsed.sitemaps) {
        const href = toFetchableUrl(child.loc);
        // Sitemap indexes cannot turn a crawl into an arbitrary cross-site fetch.
        if (href && isSameCrawlSite(href, res.finalUrl)) {
          try { await visit(href, depth + 1); }
          catch (err) { opts.log?.(`sitemap ${href} skipped: ${err instanceof Error ? err.message : String(err)}`); }
        }
      }
    }
  };
  await visit(sitemapUrl, 0);
  return out;
}
