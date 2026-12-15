/** Workspaces: `GET /workspaces`, `GET /workspaces/:ws` (apps/api/src/api/queries/workspaces.ts). */
import type { GscSource, JumpLink, PageType, RunState } from "@maintouch/shared";
import { get, post } from "./http";
import type { GithubSettings } from "./types/adapter";
export type { GithubTarget, GithubSettings } from "./types/adapter";

export type CmsAdapterType = "github_pr" | "webhook";

export interface WorkspaceSummary {
  archivedAt?: string | null;
  activityVersion?: number;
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
  archivedAt?: string | null;
  activityVersion?: number;
  crawlCoverage?: ImportPreview["coverage"];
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
    autoSync?: boolean;
    hasRows?: boolean;
    currentBatch?: boolean;
    label: string;
    connected: boolean;
    propertyUrl: string | null;
    tokenExpiresAt: string | null;
    lastSyncAt: string | null;
    lastError: unknown;
  };
  cmsAdapter: CmsAdapterType;
  cms: { adapter: CmsAdapterType; webhookUrl: string | null; webhookSecretConfigured: boolean };
  github?: GithubSettings;
  cooldown: { days: number };
  schedule: { enabled: boolean; cron: string; maxRuns: number };
  pages: { total: number; byType: Partial<Record<PageType, number>>; locked: number };
  lockedPaths: string[];
  brandProfile: { id: string; version: number; versions: number } | null;
  aeo: { latestBatchId: string | null; latestBatchAt: string | null; probes: number };
  latestAeoBatchId: string | null;
  runs: { total: number; byState: Partial<Record<RunState, number>> };
}

export const changeWebsiteActivity = (ws: string, archived: boolean, version: number) =>
  post<{ workspace: WorkspaceDetail; schedulePending: boolean }>(`/workspaces/${ws}/activity`, { archived, version, confirmed: true });

export const listWorkspaces = (signal?: AbortSignal) => get<{ items: WorkspaceSummary[] }>("/workspaces", undefined, signal);
export const getWorkspace = (ws: string, signal?: AbortSignal) => get<WorkspaceDetail>(`/workspaces/${ws}`, undefined, signal);

export interface WorkspaceOnboarding {
  workspaceId: string;
  status: "pending" | "queued" | "crawling" | "preview" | "extracting_brand" | "ready" | "failed";
  pageCount: number;
  brandProfileId: string | null;
  jobId: string | null;
  sourceIds?: string[];
  error: string | null;
}

export interface CreateWorkspace {
  siteUrl: string;
  name?: string;
  sitemapUrl?: string;
}

export const createWorkspace = (body: CreateWorkspace) => post<WorkspaceOnboarding>("/workspaces", body);
export interface ImportPreview {
  callLimit: import("./types/signals").DailyCallLimit;
  coverage: { startedAt: string; discovered: number; stored: number; failed: number; blocked: number; omitted: number;
    issues: { url: string; reason: string }[] } | null;
  target: string | null;
  sources: string[];
  items: { id: string; path: string; title: string; url: string; excerpt: string; pageType: PageType; wordCount: number;
    target: boolean; canSource: boolean; jumpLinks?: JumpLink[]; category: "manual" | "locked" | "empty" | "editorial" | "older" }[];
}

export const getImportPreview = (id: string, signal?: AbortSignal) =>
  get<ImportPreview>(`/workspaces/${id}/onboarding/preview`, undefined, signal);
export const getOnboarding = (id: string, signal?: AbortSignal) =>
  get<WorkspaceOnboarding>(`/workspaces/${id}/onboarding`, undefined, signal);
export const startOnboarding = (id: string, body: { sitemapUrl?: string; sourceIds?: string[] } = {}) =>
  post<WorkspaceOnboarding>(`/workspaces/${id}/onboarding`, body);
