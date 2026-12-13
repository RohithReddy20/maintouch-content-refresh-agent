/**
 * Live GSC sync: Search Analytics daily (date × page × query) rows → weekly rows in `gsc_metrics`
 * (source = 'live_oauth', week = Monday start, same grid as the fixture) for pages the crawler knows.
 *
 * - Window: the `weeks` (default 16) complete weeks ending before now − 3 days. Search Console "final" data lags
 *   2–3 days; including a half-reported week would look exactly like click decay to the prioritizer.
 * - Weekly aggregation: clicks / impressions summed, ctr = clicks / impressions, position = impression-weighted mean
 *   (GSC position is an average over impressions, so weighting by impressions is the exact combination).
 * - URLs are matched with the shared urlKey (www / trailing slash / fragment / tracking params insensitive). Rows for
 *   URLs that are not crawled pages are counted and ignored (gsc_metrics.page_id is required).
 * - Upsert on gsc_metrics_uq (page_id, query, date, source): re-syncing the same window is idempotent and
 *   refreshes late-arriving numbers. fixture_replay rows are never touched.
 * - A 401 from the API forces one token refresh and one retry; credential failures are recorded in
 *   gsc_last_error (health shows them), other failures as `sync_failed`.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { urlKey } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { gscMetrics, pages, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { GscApiError, querySearchAnalytics, type GscApiRow, type GscClientOptions } from "./client.js";
import { GSC_DATA_LAG_DAYS, weekStarts } from "./windows.js";
import { connectionChanged, GscError, getValidAccessToken, recordGscFailure, type GscOAuthOptions } from "./oauth.js";

export const DEFAULT_SYNC_WEEKS = 16;
/** Days of Search Console reporting lag excluded from the window. */
export { GSC_DATA_LAG_DAYS } from "./windows.js";
const DAY_MS = 86_400_000;

export interface SyncLiveGscOptions extends GscOAuthOptions {
  expectedVersion?: number;
  weeks?: number;
  now?: Date;
  api?: GscClientOptions;
  dataState?: "final" | "all";
  /** Search Analytics page size (default 25,000 = API max). */
  rowLimit?: number;
}

export interface SyncLiveGscResult {
  /** Weekly gsc_metrics rows upserted. */
  rows: number;
  /** Distinct known pages with data. */
  pages: number;
  /** Distinct weeks with data. */
  weeks: number;
  /** Daily rows returned by the API. */
  apiRows: number;
  /** Daily rows dropped because their URL is not a crawled page. */
  ignoredRows: number;
  /** Up to 20 example unknown URLs. */
  ignoredUrls: string[];
  propertyUrl: string;
  startDate: string;
  endDate: string;
  syncedAt: string;
}

/** Monday (UTC) of the week containing `day` ("YYYY-MM-DD"). */
export function weekStartOf(day: string): string {
  const d = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - dow * DAY_MS).toISOString().slice(0, 10);
}

export interface WeeklyAggregate {
  pageId: string;
  url: string;
  query: string;
  week: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

/**
 * Pure aggregation of API rows (keys = [date, page, query]) into weekly per-(page, query) rows for known pages.
 * `knownPages` maps urlKey → { id, url }.
 */
export function aggregateWeekly(
  rows: GscApiRow[],
  knownPages: Map<string, { id: string; url: string }>,
  allowedWeeks?: Set<string>,
): { weekly: WeeklyAggregate[]; ignoredRows: number; ignoredUrls: string[] } {
  const acc = new Map<string, { pageId: string; url: string; query: string; week: string; clicks: number; impressions: number; posWeighted: number }>();
  const ignored = new Set<string>();
  let ignoredRows = 0;
  for (const r of rows) {
    const [date, pageUrl, query] = r.keys;
    if (!date || !pageUrl || query === undefined) continue;
    const page = knownPages.get(urlKey(pageUrl, pageUrl));
    if (!page) {
      ignoredRows++;
      if (ignored.size < 20) ignored.add(pageUrl);
      continue;
    }
    const week = weekStartOf(date);
    if (allowedWeeks && !allowedWeeks.has(week)) continue;
    const key = `${page.id}\u0000${query}\u0000${week}`;
    const cur = acc.get(key) ?? { pageId: page.id, url: page.url, query, week, clicks: 0, impressions: 0, posWeighted: 0 };
    cur.clicks += r.clicks;
    cur.impressions += r.impressions;
    cur.posWeighted += r.position * r.impressions;
    acc.set(key, cur);
  }
  const weekly = [...acc.values()].map((a) => ({
    pageId: a.pageId,
    url: a.url,
    query: a.query,
    week: a.week,
    clicks: Math.round(a.clicks),
    impressions: Math.round(a.impressions),
    ctr: a.impressions > 0 ? Number((a.clicks / a.impressions).toFixed(6)) : 0,
    position: a.impressions > 0 ? Number((a.posWeighted / a.impressions).toFixed(2)) : 0,
  }));
  return { weekly, ignoredRows, ignoredUrls: [...ignored] };
}

export async function syncLiveGsc(db: Db, workspaceId: string, opts: SyncLiveGscOptions = {}): Promise<SyncLiveGscResult> {
  const now = opts.now ?? new Date();
  const [ws] = await db
    .select({ id: workspaces.id, siteUrl: workspaces.siteUrl, propertyUrl: workspaces.gscPropertyUrl,
      version: workspaces.gscConnectionVersion, connected: sql<boolean>`${workspaces.gscRefreshTokenEnc} is not null` })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!ws) throw new GscError("workspace_not_found", `workspace ${workspaceId} not found`, 404);
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== ws.version) throw connectionChanged();
  if (!ws.connected) throw new GscError("token_missing", "Connect this website to Search Console before syncing.", 409);
  if (!ws.propertyUrl) {
    const msg = `no Search Console property selected for ${ws.siteUrl}; reconnect with an account that has access to it`;
    await recordGscFailure(db, workspaceId, ws.version, "no_property", msg);
    throw new GscError("no_property", msg, 409);
  }
  const property = ws.propertyUrl;

  const grid = weekStarts(new Date(now.getTime() - GSC_DATA_LAG_DAYS * DAY_MS), opts.weeks ?? DEFAULT_SYNC_WEEKS);
  const startDate = grid[0]!;
  const endDate = new Date(new Date(`${grid[grid.length - 1]!}T00:00:00Z`).getTime() + 6 * DAY_MS).toISOString().slice(0, 10);
  const request = {
    startDate,
    endDate,
    dimensions: ["date", "page", "query"] as const,
    dataState: opts.dataState ?? "final",
    rowLimit: opts.rowLimit,
  };
  const fetchRows = (token: string) =>
    querySearchAnalytics(token, property, { ...request, dimensions: [...request.dimensions] }, { ...opts.api, fetch: opts.api?.fetch ?? opts.fetch });

  let apiRows: GscApiRow[];
  try {
    const token = await getValidAccessToken(db, workspaceId, { ...opts, expectedVersion: ws.version });
    try {
      apiRows = await fetchRows(token);
    } catch (err) {
      if (!(err instanceof GscApiError && err.status === 401)) throw err;
      // Access token rejected before its recorded expiry (revoked / rotated): refresh once and retry.
      apiRows = await fetchRows(await getValidAccessToken(db, workspaceId, { ...opts, expectedVersion: ws.version, forceRefresh: true }));
    }
  } catch (err) {
    if (err instanceof GscApiError) {
      const code = err.status === 401 || err.status === 403 ? "unauthorized" : "sync_failed";
      await recordGscFailure(db, workspaceId, ws.version, code, `${err.message}${code === "unauthorized" ? ` (property ${property})` : ""}`);
      throw new GscError(code, err.message, err.status === 403 ? 403 : 502, err.retryable);
    }
    throw err; // GscError from getValidAccessToken is already recorded
  }

  const pageRows = await db.select({ id: pages.id, url: pages.url }).from(pages).where(eq(pages.workspaceId, workspaceId));
  const known = new Map(pageRows.map((p) => [urlKey(p.url, p.url), p]));
  const { weekly, ignoredRows, ignoredUrls } = aggregateWeekly(apiRows, known, new Set(grid));

  const batchId = randomUUID();
  await db.transaction(async (tx) => {
    // Don't let a slow response replace a newer snapshot or follow a property switch.
    const [current] = await tx.select({ version: workspaces.gscConnectionVersion, property: workspaces.gscPropertyUrl, synced: workspaces.gscLastSyncAt })
      .from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    if (current?.version !== ws.version) throw connectionChanged();
    if (current.property !== property || (current.synced && current.synced > now)) {
      throw new GscError("sync_failed", "Search property or snapshot changed during sync. Run it again.", 409);
    }
    for (let i = 0; i < weekly.length; i += 1000) {
      await tx
        .insert(gscMetrics)
        .values(
          weekly.slice(i, i + 1000).map((w) => ({
            workspaceId,
            batchId,
            pageId: w.pageId,
            url: w.url,
            query: w.query,
            date: w.week,
            clicks: w.clicks,
            impressions: w.impressions,
            ctr: w.ctr,
            position: w.position,
            source: "live_oauth" as const,
          })),
        )
        .onConflictDoUpdate({
          target: [gscMetrics.pageId, gscMetrics.query, gscMetrics.date, gscMetrics.source],
          set: {
            batchId: sql`excluded.batch_id`,
            url: sql`excluded.url`,
            clicks: sql`excluded.clicks`,
            impressions: sql`excluded.impressions`,
            ctr: sql`excluded.ctr`,
            position: sql`excluded.position`,
          },
        });
    }
    await tx.update(workspaces).set({ gscBatchId: batchId, gscLastSyncAt: now, gscLastError: null, updatedAt: now }).where(eq(workspaces.id, workspaceId));
    await emitEvent(tx, { type: "health", workspaceId, alertIds: [`gsc_sync_stale:${workspaceId}`, `gsc_token_expired:${workspaceId}`] });
  });

  return {
    rows: weekly.length,
    pages: new Set(weekly.map((w) => w.pageId)).size,
    weeks: new Set(weekly.map((w) => w.week)).size,
    apiRows: apiRows.length,
    ignoredRows,
    ignoredUrls,
    propertyUrl: property,
    startDate,
    endDate,
    syncedAt: now.toISOString(),
  };
}
