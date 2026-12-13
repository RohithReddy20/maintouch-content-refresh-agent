import { currentSearchRows, searchIsCurrent } from "../../gsc/windows.js";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { RUN_STATES, type PageType, type RunState } from "@maintouch/shared";
import { workspaceGitHubSettings } from "../../cms/github-target.js";
import type { Db } from "../../db/client.js";
import { aeoProbeRuns, brandProfiles, gscMetrics, pages, refreshRuns, workspaces } from "../../db/schema.js";
import { loadActiveProfile, lockedPathsFor, type WorkspaceRow } from "../../refresh/context.js";
import { notFound } from "../errors.js";
import { gscModeLabel, iso } from "../serialize.js";

export async function requireWorkspace(db: Db, workspaceId: string): Promise<WorkspaceRow> {
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) throw notFound("workspace", workspaceId);
  return ws;
}

export async function latestAeoBatch(db: Db, workspaceId: string): Promise<{ batchId: string; at: string; probes: number } | null> {
  const [row] = await db
    .select({
      batchId: aeoProbeRuns.batchId,
      at: sql<Date>`max(${aeoProbeRuns.createdAt})`.mapWith((v: string | Date) => new Date(v)),
      probes: sql<number>`count(*)::int`,
    })
    .from(aeoProbeRuns)
    .where(eq(aeoProbeRuns.workspaceId, workspaceId))
    .groupBy(aeoProbeRuns.batchId)
    .orderBy(desc(sql`max(${aeoProbeRuns.createdAt})`))
    .limit(1);
  return row ? { batchId: row.batchId, at: row.at.toISOString(), probes: row.probes } : null;
}

function settingsOf(ws: WorkspaceRow, hasRows: boolean) {
  return {
    cooldownDays: ws.cooldownDays,
    diffBudget: ws.diffBudget,
    gscMode: ws.gscMode,
    gscModeLabel: gscModeLabel(ws.gscMode),
    gsc: {
      mode: ws.gscMode,
      autoSync: ws.gscAutoSync,
      hasRows,
      currentBatch: searchIsCurrent(ws),
      label: gscModeLabel(ws.gscMode),
      // Tokens are never returned; only whether they exist.
      connected: ws.gscRefreshTokenEnc !== null,
      propertyUrl: ws.gscPropertyUrl,
      tokenExpiresAt: iso(ws.gscTokenExpiresAt),
      lastSyncAt: iso(ws.gscLastSyncAt),
      lastError: ws.gscLastError,
    },
    cmsAdapter: ws.cmsAdapter,
    github: workspaceGitHubSettings(ws.githubTarget),
    cms: { adapter: ws.cmsAdapter, webhookUrl: ws.webhookUrl, webhookSecretConfigured: ws.webhookSecretEnc !== null },
    cooldown: { days: ws.cooldownDays },
    schedule: { enabled: ws.scheduleEnabled, cron: ws.scheduleCron, maxRuns: ws.scheduleMaxRuns },
  };
}

function baseOf(ws: WorkspaceRow) {
  return {
    id: ws.id,
    archivedAt: iso(ws.archivedAt),
    activityVersion: ws.activityVersion,
    name: ws.name,
    siteUrl: ws.siteUrl,
    sitemapUrl: ws.sitemapUrl,
    lastCrawlAt: iso(ws.lastCrawlAt),
    createdAt: iso(ws.createdAt),
    updatedAt: iso(ws.updatedAt),
  };
}

export async function listWorkspaces(db: Db) {
  const rows = await db.select().from(workspaces).orderBy(workspaces.createdAt);
  const ids = rows.map((w) => w.id);
  if (ids.length === 0) return { items: [] };
  const [pageCounts, runCounts] = await Promise.all([
    db
      .select({
        workspaceId: pages.workspaceId,
        total: sql<number>`count(*)::int`,
        locked: sql<number>`count(*) filter (where ${pages.locked})::int`,
      })
      .from(pages)
      .where(inArray(pages.workspaceId, ids))
      .groupBy(pages.workspaceId),
    db
      .select({ workspaceId: refreshRuns.workspaceId, state: refreshRuns.state, n: sql<number>`count(*)::int` })
      .from(refreshRuns)
      .where(inArray(refreshRuns.workspaceId, ids))
      .groupBy(refreshRuns.workspaceId, refreshRuns.state),
  ]);
  const pagesBy = new Map(pageCounts.map((p) => [p.workspaceId, p]));
  return {
    items: rows.map((ws) => {
      const runsByState: Partial<Record<RunState, number>> = {};
      for (const r of runCounts) if (r.workspaceId === ws.id) runsByState[r.state] = r.n;
      return {
        ...baseOf(ws),
        gscMode: ws.gscMode,
        gscModeLabel: gscModeLabel(ws.gscMode),
        cmsAdapter: ws.cmsAdapter,
    github: workspaceGitHubSettings(ws.githubTarget),
        scheduleEnabled: ws.scheduleEnabled,
        pageCount: pagesBy.get(ws.id)?.total ?? 0,
        lockedPageFlags: pagesBy.get(ws.id)?.locked ?? 0,
        runsByState,
        awaitingApproval: runsByState.awaiting_approval ?? 0,
      };
    }),
  };
}

export async function getWorkspaceDetail(db: Db, workspaceId: string) {
  const ws = await requireWorkspace(db, workspaceId);
  const profile = await loadActiveProfile(db, workspaceId);
  const lockedPaths = lockedPathsFor(profile?.profile ?? null);
  const [byType, runCounts, aeo, versions, searchRows] = await Promise.all([
    db
      .select({
        pageType: pages.pageType,
        n: sql<number>`count(*)::int`,
        locked: sql<number>`count(*) filter (where ${pages.locked} or ${inArray(pages.path, lockedPaths)})::int`,
      })
      .from(pages)
      .where(eq(pages.workspaceId, workspaceId))
      .groupBy(pages.pageType),
    db
      .select({ state: refreshRuns.state, n: sql<number>`count(*)::int` })
      .from(refreshRuns)
      .where(eq(refreshRuns.workspaceId, workspaceId))
      .groupBy(refreshRuns.state),
    latestAeoBatch(db, workspaceId),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(brandProfiles)
      .where(eq(brandProfiles.workspaceId, workspaceId)),
    db.select({ source: gscMetrics.source }).from(gscMetrics)
      .where(and(eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, ws.gscMode), currentSearchRows(workspaceId))).limit(1),
  ]);
  const pagesByType: Partial<Record<PageType, number>> = {};
  let total = 0;
  let locked = 0;
  for (const r of byType) {
    pagesByType[r.pageType] = r.n;
    total += r.n;
    locked += r.locked;
  }
  const runsByState: Partial<Record<RunState, number>> = {};
  for (const s of RUN_STATES) {
    const n = runCounts.find((r) => r.state === s)?.n;
    if (n) runsByState[s] = n;
  }
  return {
    ...baseOf(ws),
    ...settingsOf(ws, searchRows.length > 0),
    crawlCoverage: ws.crawlCoverage,
    pages: { total, byType: pagesByType, locked },
    lockedPaths,
    brandProfile: profile ? { id: profile.id, version: profile.version, versions: versions[0]?.n ?? 0 } : null,
    aeo: { latestBatchId: aeo?.batchId ?? null, latestBatchAt: aeo?.at ?? null, probes: aeo?.probes ?? 0 },
    latestAeoBatchId: aeo?.batchId ?? null,
    runs: { total: runCounts.reduce((s, r) => s + r.n, 0), byState: runsByState },
  };
}
