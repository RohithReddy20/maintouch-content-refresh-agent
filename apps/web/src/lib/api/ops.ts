/**
 * Operations: health + alerts, reliability, schedule, CMS + API health, settings / crawl / refresh actions
 * (apps/api/src/routes/{ops,health,workspace-actions}.ts). Response types live in ./types/ops.ts.
 */
import { get, patch, post } from "./http";
import type { ScheduleSyncResult } from "./types/common";
import type {
  AlertList,
  ApiHealth,
  CmsHealthReport,
  CrawlStarted,
  HealthReport,
  RefreshStarted,
  RefreshStartQuery,
  ReliabilityReport,
  ScheduleInfo,
  SettingsPatch,
} from "./types/ops";
import type { WorkspaceDetail } from "./workspaces";

export type * from "./types/ops";

/** PATCH /workspaces/:ws/settings */
export interface SettingsResult {
  workspace: WorkspaceDetail;
  /** Keys of the patch that were applied. */
  changed: string[];
  /** pg-boss reconciliation when schedule / GSC keys changed and an engine runs; else null (see schedulesNote). */
  schedules: ScheduleSyncResult | null;
  schedulesNote: string | null;
}

/* ---------------- health ---------------- */

export const getHealth = (ws: string, signal?: AbortSignal) => get<HealthReport>(`/workspaces/${ws}/health`, undefined, signal);

export const getAlerts = (ws: string, signal?: AbortSignal) => get<AlertList>(`/workspaces/${ws}/alerts`, undefined, signal);

export const getReliability = (ws: string, signal?: AbortSignal) =>
  get<ReliabilityReport>(`/workspaces/${ws}/reliability`, undefined, signal);

export const getSchedule = (ws: string, signal?: AbortSignal) => get<ScheduleInfo>(`/workspaces/${ws}/schedule`, undefined, signal);

/** Runs both adapters' health checks (up to 10 s each). */
export const getCmsHealth = (ws: string, signal?: AbortSignal) => get<CmsHealthReport>(`/workspaces/${ws}/cms/health`, undefined, signal);

/** Answers 503 (thrown as ApiError `http_503`) when the database is unreachable. */
export const getApiHealth = (signal?: AbortSignal) => get<ApiHealth>("/health", undefined, signal);

/* ---------------- actions ---------------- */

/** 400 `validation_error` for an invalid value (e.g. a bad cron) or an empty patch. */
export const updateSettings = (ws: string, body: SettingsPatch) => patch<SettingsResult>(`/workspaces/${ws}/settings`, body);

/** 202. Full polite sitemap crawl, or only `urls` (on-site; 400 `invalid_urls` otherwise). 503 without a worker. */
export const startCrawl = (ws: string, body: { urls?: string[] } = {}) => post<CrawlStarted>(`/workspaces/${ws}/crawl`, body);

/**
 * 202. One page (`pageId`, 422 `guard_violation` when locked / in cooldown without overrideCooldown) or the
 * prioritizer's top `limit` (409 `no_candidates`). 409 `run_lock_error` / `run_lock` when a run is already active.
 */
export const startRefresh = (ws: string, body: RefreshStartQuery = {}) => post<RefreshStarted>(`/workspaces/${ws}/refresh`, body);
