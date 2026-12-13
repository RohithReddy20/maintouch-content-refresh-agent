import { and, asc, desc, eq, getTableColumns, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { PageType } from "@maintouch/shared";
import type { Db } from "../../db/client.js";
import { cmsPublications, pages, pageVersions, refreshRuns } from "../../db/schema.js";
import { loadActiveProfile, loadGscSummary, lockedAnchorsFor, lockedPathsFor } from "../../refresh/context.js";
import { lastNoChangeAt } from "../../refresh/cooldown.js";
import { ACTIVE_RUN_STATES } from "../../prioritize/prioritize.js";
import { notFound } from "../errors.js";
import { cooldownStatus, iso, likeEscape, windowTotal } from "../serialize.js";
import { requireWorkspace } from "./workspaces.js";

export interface PageListQuery {
  type?: PageType;
  q?: string;
  locked?: boolean;
  limit: number;
  offset: number;
}

export async function listPages(db: Db, workspaceId: string, query: PageListQuery) {
  const ws = await requireWorkspace(db, workspaceId);
  const profile = await loadActiveProfile(db, workspaceId);
  const lockedPaths = lockedPathsFor(profile?.profile ?? null);
  const lockedExpr = sql<boolean>`(${pages.locked} or ${inArray(pages.path, lockedPaths)})`;

  const conds: SQL[] = [eq(pages.workspaceId, workspaceId)];
  if (query.type) conds.push(eq(pages.pageType, query.type));
  if (query.q) {
    const pattern = `%${likeEscape(query.q)}%`;
    conds.push(or(ilike(pages.title, pattern), ilike(pages.h1, pattern), ilike(pages.path, pattern))!);
  }
  if (query.locked !== undefined) conds.push(query.locked ? lockedExpr : sql`not ${lockedExpr}`);

  const rows = await db
    .select({
      id: pages.id,
      url: pages.url,
      path: pages.path,
      pageType: pages.pageType,
      title: pages.title,
      h1: pages.h1,
      wordCount: pages.wordCount,
      httpStatus: pages.httpStatus,
      lockedFlag: pages.locked,
      lockReason: pages.lockReason,
      lockedSections: pages.lockedSections,
      publishedAt: pages.publishedAt,
      modifiedAt: pages.modifiedAt,
      lastCrawledAt: pages.lastCrawledAt,
      lastPublishedAt: pages.lastPublishedAt,
      lastNoChangeAt,
      internalLinkCount: sql<number>`jsonb_array_length(${pages.internalLinks})::int`,
      sectionCount: sql<number>`jsonb_array_length(${pages.sections})::int`,
      total: sql<number>`count(*) over()::int`,
    })
    .from(pages)
    .where(and(...conds))
    .orderBy(...(query.q ? [desc(sql`lower(${pages.path}) = lower(${query.q})`)] : []), asc(pages.pageType), asc(pages.path))
    .limit(query.limit)
    .offset(query.offset);

  const ids = rows.map((r) => r.id);
  const activeRuns = ids.length
    ? await db
        .select({ id: refreshRuns.id, pageId: refreshRuns.pageId, state: refreshRuns.state })
        .from(refreshRuns)
        .where(and(inArray(refreshRuns.pageId, ids), inArray(refreshRuns.state, ACTIVE_RUN_STATES)))
    : [];
  const runByPage = new Map(activeRuns.map((r) => [r.pageId, { id: r.id, state: r.state }]));
  const lockedPathSet = new Set(lockedPaths);
  const now = new Date();

  const total = await windowTotal(rows, query.offset, () => countPages(db, conds));
  return {
    items: rows.map(({ total: _t, lockedFlag, lockedSections, ...r }) => {
      const cd = cooldownStatus(r.lastPublishedAt, ws.cooldownDays, now, r.lastNoChangeAt);
      return {
        ...r,
        publishedAt: iso(r.publishedAt),
        modifiedAt: iso(r.modifiedAt),
        lastCrawledAt: iso(r.lastCrawledAt),
        lastPublishedAt: iso(r.lastPublishedAt),
        locked: lockedFlag || lockedPathSet.has(r.path),
        lockedFlag,
        lockedPath: lockedPathSet.has(r.path),
        lockedSectionCount: lockedSections.length,
        inCooldown: cd.inCooldown,
        cooldownEndsAt: cd.cooldownEndsAt,
        activeRun: runByPage.get(r.id) ?? null,
      };
    }),
    total,
    limit: query.limit,
    offset: query.offset,
  };
}

async function countPages(db: Db, conds: SQL[]): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pages)
    .where(and(...conds));
  return row?.n ?? 0;
}

export async function getPageDetail(db: Db, workspaceId: string, pageId: string) {
  const ws = await requireWorkspace(db, workspaceId);
  const [page] = await db
    .select({ ...getTableColumns(pages), lastNoChangeAt })
    .from(pages)
    .where(and(eq(pages.id, pageId), eq(pages.workspaceId, workspaceId)));
  if (!page) throw notFound("page", pageId);
  const profile = await loadActiveProfile(db, workspaceId);
  const lockedPaths = lockedPathsFor(profile?.profile ?? null);
  const lockedAnchors = new Set(lockedAnchorsFor(page, profile?.profile ?? null));
  const profileSectionLocks = (profile?.profile.lockedSections ?? []).filter((s) => s.path === page.path);

  const [versions, publications, runs, gsc] = await Promise.all([
    db
      .select({
        id: pageVersions.id,
        version: pageVersions.version,
        source: pageVersions.source,
        contentHash: pageVersions.contentHash,
        refreshRunId: pageVersions.refreshRunId,
        cmsPublicationId: pageVersions.cmsPublicationId,
        bytes: sql<number>`octet_length(${pageVersions.markdown})::int`,
        createdAt: pageVersions.createdAt,
      })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, pageId))
      .orderBy(desc(pageVersions.version)),
    db
      .select({
        id: cmsPublications.id,
        refreshRunId: cmsPublications.refreshRunId,
        adapterType: cmsPublications.adapterType,
        idempotencyKey: cmsPublications.idempotencyKey,
        revisionHash: cmsPublications.revisionHash,
        status: cmsPublications.status,
        externalRef: cmsPublications.externalRef,
        rollbackRef: cmsPublications.rollbackRef,
        error: cmsPublications.error,
        publishedAt: cmsPublications.publishedAt,
        rolledBackAt: cmsPublications.rolledBackAt,
        createdAt: cmsPublications.createdAt,
      })
      .from(cmsPublications)
      .where(eq(cmsPublications.pageId, pageId))
      .orderBy(desc(cmsPublications.createdAt)),
    db
      .select({
        id: refreshRuns.id,
        state: refreshRuns.state,
        trigger: refreshRuns.trigger,
        priorityScore: refreshRuns.priorityScore,
        autoApprovable: refreshRuns.autoApprovable,
        createdAt: refreshRuns.createdAt,
        updatedAt: refreshRuns.updatedAt,
      })
      .from(refreshRuns)
      .where(eq(refreshRuns.pageId, pageId))
      .orderBy(desc(refreshRuns.createdAt))
      .limit(20),
    loadGscSummary(db, pageId, { workspaceId, source: ws.gscMode }),
  ]);

  const { markdown, sections, internalLinks, externalLinks, ...meta } = page;
  return {
    page: {
      ...meta,
      publishedAt: iso(meta.publishedAt),
      modifiedAt: iso(meta.modifiedAt),
      sitemapLastmod: iso(meta.sitemapLastmod),
      lastCrawledAt: iso(meta.lastCrawledAt),
      lastPublishedAt: iso(meta.lastPublishedAt),
      createdAt: iso(meta.createdAt),
      updatedAt: iso(meta.updatedAt),
      markdown,
    },
    sections: [...sections]
      .sort((a, b) => a.order - b.order)
      .map((s) => ({
        heading: s.heading,
        anchor: s.anchor,
        level: s.level,
        order: s.order,
        chars: s.markdown.length,
        locked: lockedAnchors.has(s.anchor),
      })),
    internalLinkCount: internalLinks.length,
    externalLinkCount: externalLinks.length,
    internalLinks,
    locks: {
      locked: page.locked || lockedPaths.includes(page.path),
      pageFlag: page.locked,
      lockReason: page.lockReason,
      lockedPath: lockedPaths.includes(page.path),
      lockedSections: [
        ...page.lockedSections.map((anchor) => ({ anchor, source: "page" as const, reason: null })),
        ...profileSectionLocks.map((s) => ({ anchor: s.anchor, source: "profile" as const, reason: s.reason })),
      ],
    },
    cooldown: cooldownStatus(page.lastPublishedAt, ws.cooldownDays, new Date(), page.lastNoChangeAt),
    versions: versions.map((v) => ({ ...v, createdAt: iso(v.createdAt) })),
    publications: publications.map((p) => ({
      ...p,
      publishedAt: iso(p.publishedAt),
      rolledBackAt: iso(p.rolledBackAt),
      createdAt: iso(p.createdAt),
    })),
    runs: runs.map((r) => ({ ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) })),
    gsc,
  };
}
