/**
 * GSC connection status + data-source mode toggle (product spec §2.6: "Fixture Replay" vs "Live GSC OAuth",
 * labelled everywhere the data is shown). The mode decides which gsc_metrics source the prioritizer reads.
 */
import { eq, sql } from "drizzle-orm";
import type { GscSource } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { gscMetrics, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { GscError, gscOAuthConfigured, isAuthLastError } from "./oauth.js";

export const GSC_MODE_LABELS = {
  fixture_replay: "Fixture Replay",
  live_oauth: "Live GSC OAuth",
} as const satisfies Record<GscSource, string>;

export type GscModeLabel = (typeof GSC_MODE_LABELS)[GscSource];

export interface GscStatus {
  workspaceId: string;
  mode: GscSource;
  label: GscModeLabel;
  /** True when GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are set on the server. */
  oauthConfigured: boolean;
  /** A refresh token is stored (encrypted). */
  connected: boolean;
  propertyUrl: string | null;
  /** Expiry of the stored access token (refreshed on demand; a past value is normal between syncs). */
  tokenExpiresAt: string | null;
  lastSyncAt: string | null;
  /** "<code>: <message>" from the last failed token refresh / sync, null when healthy. */
  lastError: string | null;
  /** lastError is a credential problem (revoked / expired / unauthorized): the user must reconnect. */
  needsReconnect: boolean;
  rowsBySource: Record<GscSource, number>;
  /** Latest week with data per source ("YYYY-MM-DD" Monday), null when none. */
  latestWeekBySource: Record<GscSource, string | null>;
}

export async function gscStatus(db: Db, workspaceId: string): Promise<GscStatus> {
  const [ws] = await db
    .select({
      id: workspaces.id,
      mode: workspaces.gscMode,
      refresh: workspaces.gscRefreshTokenEnc,
      propertyUrl: workspaces.gscPropertyUrl,
      tokenExpiresAt: workspaces.gscTokenExpiresAt,
      lastSyncAt: workspaces.gscLastSyncAt,
      lastError: workspaces.gscLastError,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!ws) throw new GscError("workspace_not_found", `workspace ${workspaceId} not found`, 404);

  const counts = await db
    .select({
      source: gscMetrics.source,
      rows: sql<number>`count(*)::int`,
      latest: sql<string | null>`max(${gscMetrics.date})::text`,
    })
    .from(gscMetrics)
    .where(eq(gscMetrics.workspaceId, workspaceId))
    .groupBy(gscMetrics.source);
  const rowsBySource: Record<GscSource, number> = { fixture_replay: 0, live_oauth: 0 };
  const latestWeekBySource: Record<GscSource, string | null> = { fixture_replay: null, live_oauth: null };
  for (const c of counts) {
    rowsBySource[c.source] = Number(c.rows);
    latestWeekBySource[c.source] = c.latest;
  }

  return {
    workspaceId,
    mode: ws.mode,
    label: GSC_MODE_LABELS[ws.mode],
    oauthConfigured: gscOAuthConfigured(),
    connected: ws.refresh !== null,
    propertyUrl: ws.propertyUrl,
    tokenExpiresAt: ws.tokenExpiresAt?.toISOString() ?? null,
    lastSyncAt: ws.lastSyncAt?.toISOString() ?? null,
    lastError: ws.lastError,
    needsReconnect: ws.refresh !== null && isAuthLastError(ws.lastError),
    rowsBySource,
    latestWeekBySource,
  };
}

/**
 * Switch the data source the prioritizer reads. `live_oauth` without a stored token is allowed (the user may be
 * about to connect) but raises a critical `gsc_token_missing` health alert until a token exists.
 */
export async function setGscMode(db: Db, workspaceId: string, mode: GscSource): Promise<GscStatus> {
  const updated = await db
    .update(workspaces)
    .set({ gscMode: mode, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId))
    .returning({ id: workspaces.id });
  if (updated.length === 0) throw new GscError("workspace_not_found", `workspace ${workspaceId} not found`, 404);
  await emitEvent(db, {
    type: "health",
    workspaceId,
    alertIds: [`gsc_fixture_mode:${workspaceId}`, `gsc_token_missing:${workspaceId}`, `gsc_sync_stale:${workspaceId}`],
  });
  return gscStatus(db, workspaceId);
}
