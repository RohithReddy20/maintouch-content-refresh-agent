/** Workspaces: `GET /workspaces`, `GET /workspaces/:ws` (apps/api/src/api/queries/workspaces.ts). */
import type { GscSource, PageType, RunState } from "@maintouch/shared";
import { get } from "./http";

export type CmsAdapterType = "github_pr" | "webhook";

export interface WorkspaceSummary {
  id: string;
  name: string;
  siteUrl: string;
  sitemapUrl: string | null;
  lastCrawlAt: string | null;
  createdAt: string;
  updatedAt: string;
  gscMode: GscSource;
  gscModeLabel: string;
  cmsAdapter: CmsAdapterType;
  scheduleEnabled: boolean;
  pageCount: number;
  lockedPageFlags: number;
  runsByState: Partial<Record<RunState, number>>;
  awaitingApproval: number;
}

export interface WorkspaceDetail {
  id: string;
  name: string;
  siteUrl: string;
  sitemapUrl: string | null;
  lastCrawlAt: string | null;
  createdAt: string;
  updatedAt: string;
  cooldownDays: number;
  diffBudget: number;
  gscMode: GscSource;
  gscModeLabel: string;
  gsc: {
    mode: GscSource;
    label: string;
    connected: boolean;
    propertyUrl: string | null;
    tokenExpiresAt: string | null;
    lastSyncAt: string | null;
    lastError: unknown;
  };
  cmsAdapter: CmsAdapterType;
  cms: { adapter: CmsAdapterType; webhookUrl: string | null; webhookSecretConfigured: boolean };
  cooldown: { days: number };
  schedule: { enabled: boolean; cron: string; maxRuns: number };
  pages: { total: number; byType: Partial<Record<PageType, number>>; locked: number };
  lockedPaths: string[];
  brandProfile: { id: string; version: number; versions: number } | null;
  aeo: { latestBatchId: string | null; latestBatchAt: string | null; probes: number };
  latestAeoBatchId: string | null;
  runs: { total: number; byState: Partial<Record<RunState, number>> };
}

export const listWorkspaces = (signal?: AbortSignal) => get<{ items: WorkspaceSummary[] }>("/workspaces", undefined, signal);
export const getWorkspace = (ws: string, signal?: AbortSignal) => get<WorkspaceDetail>(`/workspaces/${ws}`, undefined, signal);
