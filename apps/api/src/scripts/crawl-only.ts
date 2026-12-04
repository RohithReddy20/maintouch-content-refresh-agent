/**
 * Crawl https://maintouch.com into Postgres (no LLM calls).
 *   pnpm --filter @maintouch/api exec tsx src/scripts/crawl-only.ts [--max-blogs=N] [--max-integrations=N] [--max-resources=N] [--types=blog,platform]
 */
import { PAGE_TYPES, type PageType } from "@maintouch/shared/schemas";
import { closeDb, getDb } from "../db/client.js";
import { ensureWorkspace } from "../db/workspace.js";
import { crawlSite, type CrawlOptions } from "../crawler/crawl.js";

function numArg(name: string): number | undefined {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number`);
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
  const db = getDb();
  const { id: workspaceId } = await ensureWorkspace(db, {
    name: "Maintouch",
    siteUrl: "https://maintouch.com",
    sitemapUrl: "https://maintouch.com/sitemap.xml",
  });
  console.log(`workspace ${workspaceId}`);
  const opts: CrawlOptions = { log: (m) => console.log(`crawl: ${m}`) };
  const maxBlogs = numArg("max-blogs");
  const maxIntegrations = numArg("max-integrations");
  const maxResources = numArg("max-resources");
  const includeTypes = typesArg();
  if (maxBlogs !== undefined) opts.maxBlogs = maxBlogs;
  if (maxIntegrations !== undefined) opts.maxIntegrations = maxIntegrations;
  if (maxResources !== undefined) opts.maxResources = maxResources;
  if (includeTypes) opts.includeTypes = includeTypes;

  const report = await crawlSite(db, workspaceId, opts);
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
