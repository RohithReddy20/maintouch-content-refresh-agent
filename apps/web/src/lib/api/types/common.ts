/**
 * Response shapes shared by several API modules. Type-only (never imports ../http), so
 * apps/api/src/api/web-contract.typetest.ts can compile these files against the API's real return types.
 *
 * Timestamps are ISO-8601 strings. `createdAt` / `updatedAt` are always present; other timestamps the API serializes
 * through its `iso()` helper are typed `string | null` exactly as the server declares them.
 */
import type { CmsAdapterType } from "./adapter";

/** How a refresh run was started (refresh_runs.trigger). */
export type RunTrigger = "m1_eval" | "manual" | "schedule";

/** Offset pagination envelope (`?limit=&offset=`); `total` counts every match, not just this page. */
export interface Paginated<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

/** Per-status claim counts. */
export interface ClaimCounts {
  verified: number;
  needs_review: number;
  ungrounded: number;
}

/** Refresh cooldown after publication or a no-change assessment of the current snapshot. */
export interface CooldownStatus {
  lastPublishedAt: string | null;
  lastNoChangeAt: string | null;
  cooldownDays: number;
  cooldownEndsAt: string | null;
  inCooldown: boolean;
  /** Whole days left (ceil); 0 when not in cooldown. */
  daysRemaining: number;
}

export type PublicationStatus = "pending" | "published" | "failed" | "rolled_back";

/** A cms_publications row (one per runId + revisionHash + adapter). */
export interface Publication {
  id: string;
  refreshRunId: string;
  pageId: string;
  adapterType: CmsAdapterType;
  /** `${runId}:${revisionHash}:${adapterType}`; the exactly-once key. */
  idempotencyKey: string;
  revisionHash: string;
  status: PublicationStatus;
  /** github_pr local: merge SHA; github_pr remote: PR URL; webhook: receiver ack id. */
  externalRef: string | null;
  /** Revert commit SHA / revert PR URL / rollback delivery id. */
  rollbackRef: string | null;
  /** Unified diff of the published document. */
  diff: string | null;
  /** Adapter-specific record (revisionHash, hunkIds, page, contentPath, summary, mode, details, rollback). */
  payload: unknown;
  error: string | null;
  publishedAt: string | null;
  rolledBackAt: string | null;
  createdAt: string;
}

/** Why a page_versions snapshot exists; `pre_publish` is the rollback target. */
export type PageVersionSource = "crawl" | "pre_publish" | "publish" | "rollback";

export interface PageVersion {
  id: string;
  version: number;
  source: PageVersionSource;
  contentHash: string;
  refreshRunId: string | null;
  cmsPublicationId: string | null;
  createdAt: string;
}

/** Result of the pg-boss schedule reconciliation that settings / GSC-mode changes trigger. */
export interface ScheduleSyncResult {
  scheduled: { queue: string; key: string; cron: string }[];
  unscheduled: { queue: string; key: string }[];
  errors: { queue: string; key: string; error: string }[];
}
