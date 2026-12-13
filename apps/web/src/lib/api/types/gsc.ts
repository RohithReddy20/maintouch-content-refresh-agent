/** Google Search Console shapes (apps/api/src/gsc/status.ts, src/routes/gsc.ts). Type-only. */
import type { GscSource } from "@maintouch/shared";
import type { ScheduleSyncResult } from "./common";

export type GscModeLabel = "Fixture Replay" | "Live GSC OAuth";

export interface GscStatus {
  queueAvailable?: boolean;
  workspaceId: string;
  /** Which gsc_metrics source the prioritizer reads. */
  mode: GscSource;
  label: GscModeLabel;
  /** GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are set on the server (Connect is possible). */
  oauthConfigured: boolean;
  /** A refresh token is stored. */
  connected: boolean;
  autoSync?: boolean;
  connectionVersion: number;
  retainedLiveRows: number;
  propertyUrl: string | null;
  /** Expiry of the stored access token (a past value is normal between syncs). */
  tokenExpiresAt: string | null;
  lastSyncAt: string | null;
  currentBatch?: boolean;
  /** "<code>: <message>" from the last failed token refresh / sync; null when healthy. */
  lastError: string | null;
  /** lastError is a credential problem: the user must reconnect. */
  needsReconnect: boolean;
  rowsBySource: Record<GscSource, number>;
  /** Latest week with data per source ("YYYY-MM-DD" Monday). */
  latestWeekBySource: Record<GscSource, string | null>;
}

/** POST /workspaces/:ws/gsc/mode */
export interface GscModeResult {
  status: GscStatus;
  /** null when no workflow engine runs in the API process (see schedulesNote). */
  schedules: ScheduleSyncResult | null;
  schedulesNote: string | null;
}

/** GET /workspaces/:ws/gsc/oauth/authorize: navigate the browser to `url`. */
export interface GscAuthorize {
  workspaceId: string;
  url: string;
  /** Lifetime of the signed OAuth state. */
  expiresInSec: number;
}

/** POST /workspaces/:ws/gsc/sync (202). */
export interface GscSyncStarted {
  workspaceId: string;
  jobId: string | null;
  queued: boolean;
}
