/**
 * Crawl any public website into Postgres (no LLM calls).
 *   pnpm crawl --site=https://example.com [--name=Example] [--sitemap=https://example.com/sitemap.xml] [--max-pages=250]
 */
import { PAGE_TYPES, type PageType } from "@maintouch/shared/schemas";
import { closeDb, getDb } from "../db/client.js";
import { ensureWorkspace } from "../db/workspace.js";
import { crawlSite, type CrawlOptions } from "../crawler/crawl.js";
import { validatePublicUrl } from "../crawler/public-url.js";

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

function numArg(name: string): number | undefined {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

function typesArg(): PageType[] | undefined {
  const raw = process.argv.find((a) => a.startsWith("--types="))?.split("=")[1];
  if (!raw) return undefined;
  const types = raw.split(",").map((t) => t.trim());
  for (const t of types) if (!(PAGE_TYPES as readonly string[]).includes(t)) throw new Error(`unknown page type ${t}`);
  return types as PageType[];
}

async function main(): Promise<void> {
  if (process.argv.includes("--help")) {
    console.log("Usage: pnpm crawl --site=https://example.com [--name=Example] [--sitemap=URL] [--max-pages=250] [--max-blogs=N] [--max-integrations=N] [--max-resources=N] [--types=blog,platform]");
    return;
  }
  const input = arg("site");
  if (!input) throw new Error("Pass --site=https://your-website.com. This command does not choose a demo website for you.");
  const site = validatePublicUrl(input);
  if (site.pathname !== "/" || site.search) throw new Error("--site must be a website origin without a page path or query");
  const sitemap = validatePublicUrl(arg("sitemap") ?? new URL("/sitemap.xml", site).href);
  if (sitemap.origin !== site.origin) throw new Error("--sitemap must use the website's origin");
  const opts: CrawlOptions = { log: (m) => console.log(`crawl: ${m}`) };
  const maxBlogs = numArg("max-blogs");
  const maxPages = numArg("max-pages");
  const maxIntegrations = numArg("max-integrations");
  const maxResources = numArg("max-resources");
  const includeTypes = typesArg();
  if (maxBlogs !== undefined) opts.maxBlogs = maxBlogs;
  if (maxPages !== undefined) {
    if (maxPages < 1 || maxPages > 1000) throw new Error("--max-pages must be between 1 and 1000");
    opts.maxPages = maxPages;
  }
  if (maxIntegrations !== undefined) opts.maxIntegrations = maxIntegrations;
  if (maxResources !== undefined) opts.maxResources = maxResources;
  if (includeTypes) opts.includeTypes = includeTypes;

  const db = getDb();
  const { id: workspaceId } = await ensureWorkspace(db, {
    name: arg("name")?.trim() || site.hostname,
    siteUrl: site.origin,
    sitemapUrl: sitemap.href,
  });
  console.log(`workspace ${workspaceId}`);
  const report = await crawlSite(db, workspaceId, opts);
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
