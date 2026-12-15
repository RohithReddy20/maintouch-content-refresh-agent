import { desc, and, eq, sql } from "drizzle-orm";
import { normalizeUrl, type JumpLink } from "@maintouch/shared";
import { notFound } from "../api/errors.js";
import { selectBrandSourcePages } from "../brand/extract.js";
import { brandProfiles, pages, workspaces } from "../db/schema.js";
import { isEditorialDetail } from "../prioritize/prioritize.js";
import { hasEditableContent, lockedAnchorsFor } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";

export const MAX_SOURCES = 8;

/** All excerpts come from this workspace. A previous crawl is never offered as a fresh brand source. */
export async function importPreview(db: DbExecutor, ws: string) {
  const [site] = await db.select({ coverage: workspaces.crawlCoverage, target: workspaces.startUrl })
    .from(workspaces).where(eq(workspaces.id, ws));
  if (!site) throw notFound("workspace", ws);
  const [brand] = await db.select({ profile: brandProfiles.profile }).from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, ws), brandProfiles.active)).orderBy(desc(brandProfiles.version)).limit(1);
  const target = site.target && normalizeUrl(site.target, site.target);
  const rows = await db.select({
    id: pages.id, path: pages.path, url: pages.url, pageType: pages.pageType, title: pages.title,
    latestFetchFailure: pages.latestFetchFailure, httpStatus: pages.httpStatus, sections: pages.sections, lockedSections: pages.lockedSections,
    locked: pages.locked, lastCrawledAt: pages.lastCrawledAt, wordCount: pages.wordCount,
    excerpt: sql<string>`left(${pages.markdown}, 240)`,
  }).from(pages).where(eq(pages.workspaceId, ws)).orderBy(desc(pages.lastCrawledAt), pages.url);
  const since = Date.parse(site.coverage?.startedAt ?? "") || 0;
  const items = rows.map(p => {
    const stale = p.lastCrawledAt.getTime() < since;
    const readable = !p.latestFetchFailure && !!p.excerpt.trim() && p.httpStatus === 200;
    const category = stale ? "older" : !readable ? "empty" :
      p.locked || brand?.profile.lockedPages.includes(p.path) || !hasEditableContent(p, brand?.profile ?? null)
        ? "locked" : isEditorialDetail(p) ? "editorial" : "manual";
    const jumpLinks: JumpLink[] = [];
    if (category === "editorial") {
      const locked = new Set(lockedAnchorsFor(p, brand?.profile ?? null));
      for (const section of p.sections) {
        if (section.jumpLinks && !locked.has(section.anchor)) jumpLinks.push(...section.jumpLinks);
      }
    }
    return { id: p.id, path: p.path, url: p.url, pageType: p.pageType, title: p.title, wordCount: p.wordCount,
      ...(jumpLinks.length ? { jumpLinks } : {}),
      excerpt: p.excerpt, category, target: p.url === target, canSource: readable && !stale };
  });
  const sources = selectBrandSourcePages(items.filter(p => p.canSource), MAX_SOURCES).map(p => p.id);
  return { coverage: site.coverage, target, items, sources };
}
