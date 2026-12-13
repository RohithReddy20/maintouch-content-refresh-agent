/**
 * pg-boss queue names, job payloads and queue policies for the durable workflow engine.
 *
 * Every queue lives in the pg-boss schema (`PGBOSS_SCHEMA ?? "pgboss"`); payloads are ids only — the state they
 * refer to lives in the application tables, so a job can always be re-run from what Postgres says now.
 */
import type { Queue } from "pg-boss";

export const QUEUES = {
  advance: "refresh-advance", // data { runId }            — executes ONE step for the run's persisted state
  crawl: "workspace-crawl", // data { workspaceId, urls?: string[] }
  weekly: "workspace-weekly", // data { workspaceId }      — cron tick (pg-boss schedule, key = workspaceId)
  resume: "maintenance-resume", // data {}                   — resume sweep (on start + every 10 min)
  aeoProbe: "aeo-probe",
  gscSync: "gsc-sync", // data { workspaceId }      — handler = C's syncLiveGsc (injected)
  dead: "refresh-dead", // dead-letter queue for advance/crawl/weekly/gsc jobs
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export const ALL_QUEUES: readonly QueueName[] = Object.values(QUEUES);

export interface AdvanceJobData {
  runId: string;
}
export interface CrawlJobData {
  workspaceId: string;
  urls?: string[];
  /** Complete website setup, resuming after a successful full crawl or brand extraction. */
  initialize?: boolean;
  sourceIds?: string[];
}
export interface AeoProbeJobData {
  workspaceId: string;
  batchId: string;
  requestId?: string;
  retryOfBatchId?: string;
  promptIds: string[];
  generatePrompts: boolean;
  engines: { slot: string; persona: string }[];
  runsPerPrompt: number;
}
export interface WeeklyJobData {
  workspaceId: string;
  activityVersion?: number;
}
export interface GscSyncJobData {
  connectionVersion?: number;
  workspaceId: string;
}

/** pg-boss retry policy for infrastructure errors that escape a handler (step-level retries happen in runStep). */
export interface JobRetryPolicy {
  retryLimit: number;
  /** Seconds (integer). With `retryBackoff` the delay grows ~ retryDelay × 2^retryCount (with jitter). */
  retryDelay: number;
  retryBackoff: boolean;
  /** Cap for the backoff delay, seconds (only used with retryBackoff). */
  retryDelayMax?: number;
}

export const DEFAULT_JOB_RETRY: JobRetryPolicy = { retryLimit: 3, retryDelay: 5, retryBackoff: true, retryDelayMax: 300 };

/** Resume sweep cadence (crash-safe resume of runs that hold no job). */
export const RESUME_CRON = "*/10 * * * *";
/** Daily live-GSC sync for workspaces in `live_oauth` mode. */
export const GSC_SYNC_CRON = "0 5 * * *";
/** Schedule key of the single global resume schedule. */
export const RESUME_SCHEDULE_KEY = "global";

const HOUR = 3600;
const DAY = 24 * HOUR;

function retryOptions(retry: JobRetryPolicy): Pick<Queue, "retryLimit" | "retryDelay" | "retryBackoff" | "retryDelayMax"> {
  return {
    retryLimit: retry.retryLimit,
    retryDelay: retry.retryDelay,
    retryBackoff: retry.retryBackoff,
    ...(retry.retryBackoff && retry.retryDelayMax !== undefined ? { retryDelayMax: retry.retryDelayMax } : {}),
  };
}

export interface QueueDefinition {
  name: QueueName;
  options: Omit<Queue, "name">;
}

/**
 * Queue policies:
 * - advance (`stately`, singletonKey = runId): at most one queued and one active job per run, so a run never has two
 *   steps executing at once (across processes) and re-enqueueing is idempotent. Heartbeats let pg-boss notice a
 *   crashed worker within a minute while a live multi-minute LLM step keeps its claim.
 * - crawl (`singleton`, singletonKey = workspaceId): crawls of one site never overlap (polite), requests queue up.
 * - weekly / gsc-sync (`stately`, key = workspaceId): a slow tick is never doubled up by the next cron firing.
 * - resume (`stately`, no key): one sweep queued + one running, globally.
 * Terminal failures of advance/crawl/weekly/gsc jobs are copied to the dead-letter queue (kept 30 days).
 */
export function queueDefinitions(retry: JobRetryPolicy): QueueDefinition[] {
  const r = retryOptions(retry);
  return [
    { name: QUEUES.dead, options: { policy: "standard", retryLimit: 0, retentionSeconds: 30 * DAY } },
    {
      name: QUEUES.advance,
      options: { policy: "stately", ...r, deadLetter: QUEUES.dead, heartbeatSeconds: 60, expireInSeconds: 3 * HOUR },
    },
    {
      name: QUEUES.crawl,
      options: { policy: "singleton", ...r, deadLetter: QUEUES.dead, heartbeatSeconds: 60, expireInSeconds: 2 * HOUR },
    },
    {
      name: QUEUES.aeoProbe,
      options: { policy: "exclusive", ...r, deadLetter: QUEUES.dead, heartbeatSeconds: 60, expireInSeconds: 3 * HOUR, deleteAfterSeconds: 30 * DAY },
    },
    { name: QUEUES.weekly, options: { policy: "stately", ...r, deadLetter: QUEUES.dead, expireInSeconds: 30 * 60 } },
    { name: QUEUES.resume, options: { policy: "stately", retryLimit: 1, expireInSeconds: 30 * 60 } },
    { name: QUEUES.gscSync, options: { policy: "stately", ...r, deadLetter: QUEUES.dead, expireInSeconds: 30 * 60 } },
  ];
}
