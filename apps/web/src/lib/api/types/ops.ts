/**
 * Operations shapes: workspace health + alerts (apps/api/src/health/monitor.ts, src/health/site-findings.ts),
 * reliability / schedule / CMS health (src/routes/ops.ts, src/worker/engine.ts), API health (src/routes/health.ts)
 * and the workspace actions (src/routes/workspace-actions.ts). Type-only; see ./common.ts for timestamps.
 */
import type { GscSource, RunState } from "@maintouch/shared";
import type { CmsAdapterType, GithubTarget } from "./adapter";
import type { RunTrigger } from "./common";
import type { GscModeLabel, GscStatus } from "./gsc";

/* ------------------------------------------------------------------ */
/* Site findings (health report + alert evidence)                      */
/* ------------------------------------------------------------------ */

export type OfferClass = "free_tier" | "free_for_period" | "free_prompt_quota" | "trial_length" | "discount";

export interface OfferClaimedValue {
  /** Normalized: "free tier", "1 year", "35 prompts", "5 days", "2 months free", "20% off". */
  value: string;
  /** Pages stating it. */
  pages: number;
  /** The pricing reference supports it. */
  supported: boolean;
}

export interface OfferExample {
  url: string;
  sentence: string;
  value: string;
}

export interface OfferClassFinding {
  class: OfferClass;
  label: string;
  status: "contradicted" | "consistent";
  /** Pages whose own offer copy makes this kind of claim. */
  pagesWithClaim: number;
  /** Pages with at least one claim of this class the pricing reference does not support. */
  contradictingPages: number;
  /** Contradicting page URLs, sorted. */
  urls: string[];
  /** Contradicting values first. */
  claimedValues: OfferClaimedValue[];
  /** What the pricing page + pricing facts say for this class (empty = nothing). */
  referenceValues: string[];
  examples: OfferExample[];
  explanation: string;
}

export interface PricingEvidence {
  source: "pricing_page" | "brand_fact";
  url: string;
  text: string;
  factId?: string;
}

/** Site-level offer-copy contradiction (blog offer language vs the pricing page / pricing facts). */
export interface OfferReviewRow {
  pageId: string;
  url: string;
  crawledAt: string;
  evidenceHash: string;
  excerpts: { offer: string; sentence: string; reference: string[] }[];
  latest: { id: string; decision: "valid" | "expired" | "unresolved"; note: string; at: string; current: boolean } | null;
}

export interface OfferCopyFinding {
  reviews?: OfferReviewRow[];
  pricingCrawls?: { url: string; crawledAt: string }[];
  /** Stable alert id: "offer_copy_contradiction:<workspaceId>". */
  id: string;
  workspaceId: string;
  pageType: string;
  scannedPages: number;
  /** Pages with at least one contradicted claim the brand itself makes. */
  affectedPages: number;
  affectedUrls: string[];
  /** Pages with contradicting offer language before attribution (the naive count). */
  pagesWithOfferLanguage: number;
  classes: OfferClassFinding[];
  pricing: {
    urls: string[];
    factIds: string[];
    /** Offer values per class found on the pricing reference. */
    offers: Record<OfferClass, string[]>;
    evidence: PricingEvidence[];
  };
  /** Offer-bearing sentences not attributed to the brand, by reason. */
  excludedSentences: { thirdParty: number; generic: number; question: number; negated: number; ambiguous: number };
  summary: string;
  recommendation: string;
  decision: "keep_offer_copy_locked";
  routeTo: "pricing_owner";
}

export type CannibalizationSource = "run_target_query" | "page_title_overlap";

export interface CannibalizationLink {
  source: CannibalizationSource;
  fromUrl: string;
  toUrl: string;
  candidate: string;
  matchedField: "title" | "h1" | "slug" | "heading" | "keyword";
  matchedText: string;
  similarity: number;
  tokenOverlap: number;
  /** run_target_query links only. */
  runId?: string;
}

/** Pages competing for one topic (block-level overlaps). */
export interface CannibalizationCluster {
  /** Stable: "cannibalization_cluster:<hash of sorted urls>". */
  id: string;
  urls: string[];
  /** The colliding target query, else the topic of the strongest title overlap. */
  topic: string;
  severity: "block";
  sources: CannibalizationSource[];
  sharedQueries: string[];
  sharedHeadings: string[];
  links: CannibalizationLink[];
  runIds: string[];
  observedQueries?: { query: string; urls: string[] }[];
  /** First comparison page. */
  primaryUrl: string;
  /** Ordering rationale. */
  primaryBasis: string;
  recommendation: string;
}

/* ------------------------------------------------------------------ */
/* Alerts                                                              */
/* ------------------------------------------------------------------ */

export type HealthSeverity = "critical" | "warning" | "info";

export type HealthAlertKind =
  | "gsc_token_missing"
  | "gsc_token_expired"
  | "gsc_sync_stale"
  | "gsc_fixture_mode"
  | "crawl_stale"
  | "runs_failed"
  | "jobs_dead_lettered"
  | "offer_copy_contradiction"
  | "cannibalization_cluster";

interface HealthAlertBase {
  /** Stable while the condition persists (dedupe / acknowledgement key). */
  id: string;
  severity: HealthSeverity;
  title: string;
  detail: string;
  recommendation: string;
  detectedAt: string;
}

export interface GscFixtureModeAlert extends HealthAlertBase {
  kind: "gsc_fixture_mode";
  evidence: { mode: GscSource; label: GscModeLabel; rowsBySource: Record<GscSource, number>; connected: boolean };
}

export interface GscTokenMissingAlert extends HealthAlertBase {
  kind: "gsc_token_missing";
  evidence: { mode: GscSource; oauthConfigured: boolean; liveRows: number };
}

export interface GscTokenExpiredAlert extends HealthAlertBase {
  kind: "gsc_token_expired";
  evidence: {
    /** Parsed error code, e.g. "invalid_grant". */
    code: string | null;
    lastError: string | null;
    tokenExpiresAt: string | null;
    lastSyncAt: string | null;
    propertyUrl: string | null;
  };
}

export interface GscSyncStaleAlert extends HealthAlertBase {
  kind: "gsc_sync_stale";
  evidence: { lastSyncAt: string | null; ageDays: number | null; lastError: string | null; propertyUrl: string | null; liveRows: number };
}

export interface CrawlStaleAlert extends HealthAlertBase {
  kind: "crawl_stale";
  evidence: { lastCrawlAt: string | null; ageDays: number | null; pages: number; thresholdDays: number };
}

export interface FailedRunEvidence {
  runId: string;
  trigger: RunTrigger;
  url: string;
  error: string | null;
  at: string;
}

export interface RunsFailedAlert extends HealthAlertBase {
  kind: "runs_failed";
  /** Up to 10 failures, newest first; `total` counts all. */
  evidence: { failures: FailedRunEvidence[]; total: number };
}

export interface JobsDeadLetteredAlert extends HealthAlertBase {
  kind: "jobs_dead_lettered";
  /** Empty when the dead-letter queue itself could not be read (alert id ends with ":check"). */
  evidence: { queue: string; count: number; lastError: string | null } | Record<string, never>;
}

export interface OfferClassEvidence {
  class: OfferClass;
  contradictingPages: number;
  claimedValues: OfferClaimedValue[];
  referenceValues: string[];
  example: OfferExample | null;
}

export interface OfferCopyAlert extends HealthAlertBase {
  kind: "offer_copy_contradiction";
  evidence: {
    affectedPages: number;
    scannedPages: number;
    pagesWithOfferLanguage: number;
    /** Contradicted classes only. */
    classes: OfferClassEvidence[];
    affectedUrls: string[];
    pricingEvidence: PricingEvidence[];
    routeTo: "pricing_owner";
  };
}

export interface CannibalizationAlertLink {
  from: string;
  to: string;
  source: CannibalizationSource;
  candidate: string;
  /** "<matchedField>: <matchedText>". */
  matched: string;
  similarity: number;
  tokenOverlap: number;
}

export interface CannibalizationAlert extends HealthAlertBase {
  kind: "cannibalization_cluster";
  evidence: {
    urls: string[];
    topic: string;
    sharedQueries: string[];
    sharedHeadings: string[];
    sources: CannibalizationSource[];
    runIds: string[];
    primaryUrl: string;
    primaryBasis: string;
    links: CannibalizationAlertLink[];
  };
}

/** Discriminated by `kind`; sorted critical → info, then system failures before content findings. */
export type HealthAlert =
  | GscFixtureModeAlert
  | GscTokenMissingAlert
  | GscTokenExpiredAlert
  | GscSyncStaleAlert
  | CrawlStaleAlert
  | RunsFailedAlert
  | JobsDeadLetteredAlert
  | OfferCopyAlert
  | CannibalizationAlert;

/* ------------------------------------------------------------------ */
/* Health report                                                       */
/* ------------------------------------------------------------------ */

export type HealthStatus = "ok" | "degraded" | "critical";

/** GET /workspaces/:ws/health */
export interface HealthReport {
  workspaceId: string;
  /** critical if any critical alert, degraded if any warning. */
  status: HealthStatus;
  checkedAt: string;
  gsc: GscStatus;
  crawl: { lastCrawlAt: string | null; ageDays: number | null; stale: boolean };
  runs: { failedLast7d: number; byState: Partial<Record<RunState, number>> };
  alerts: HealthAlert[];
  siteFindings: { offerCopy: OfferCopyFinding | null; cannibalizationClusters: CannibalizationCluster[] };
  /** Checks that could not run (they never fail the whole report). */
  errors: string[];
  /** Whether a workflow engine runs in the API process (dead letters are only checked with one). */
  worker: { available: boolean; deadLettersChecked: boolean };
}

/** GET /workspaces/:ws/alerts */
export interface AlertList {
  workspaceId: string;
  status: HealthStatus;
  checkedAt: string;
  /** Counts over all alerts (before the severity filter). */
  counts: Record<HealthSeverity, number>;
  alerts: HealthAlert[];
  errors: string[];
}

export interface HealthQuery {
  /** Live GSC mode: exercise the token refresh now so a revoked grant shows up immediately. */
  probeToken?: boolean;
}

export interface AlertsQuery extends HealthQuery {
  severity?: HealthSeverity;
}

/* ------------------------------------------------------------------ */
/* Reliability                                                         */
/* ------------------------------------------------------------------ */

export type QueueName = "refresh-advance" | "workspace-crawl" | "workspace-weekly" | "aeo-probe" | "maintenance-resume" | "gsc-sync" | "refresh-dead";

export interface QueueCounts {
  /** created + retry. */
  queued: number;
  active: number;
  failed: number;
  completed: number;
  retry: number;
}

export interface EngineSchedule {
  queue: string;
  /** workspaceId for per-workspace schedules, "global" for the resume sweep. */
  key: string;
  cron: string;
  timezone: string;
  workspaceId: string | null;
  updatedAt: string;
}

export interface DeadLetterJob {
  id: string;
  sourceQueue: string | null;
  sourceJobId: string | null;
  runId: string | null;
  workspaceId: string | null;
  error: string | null;
  retryCount: number | null;
  deadLetteredAt: string;
  data: unknown;
}

export interface DeadLetterSummary {
  queue: string;
  count: number;
  lastError?: string;
}

export type WorkerAvailability =
  | { available: true; started: boolean; workersRunning: boolean; schema: string }
  | { available: false; note: string };

export interface FailedRunItem {
  id: string;
  trigger: RunTrigger;
  error: string | null;
  updatedAt: string;
  completedAt: string | null;
  pageId: string;
  url: string;
  path: string;
}

export interface FailedStepItem {
  id: string;
  runId: string;
  step: RunState;
  attempt: number;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  runState: RunState;
}

/** GET /workspaces/:ws/reliability. Engine-backed fields are null when no engine runs in the API process. */
export interface ReliabilityReport {
  workspaceId: string;
  checkedAt: string;
  worker: WorkerAvailability;
  /** Counts of jobs belonging to this workspace. */
  queues: Record<QueueName, QueueCounts> | null;
  schedules: EngineSchedule[] | null;
  deadLetters: DeadLetterJob[] | null;
  deadLetterSummary: DeadLetterSummary[] | null;
  runs: { byState: Partial<Record<RunState, number>> };
  /** Step attempts started in the last 7 days. */
  steps7d: { attempts: number; failed: number; retried: number; retriedSucceeded: number; running: number };
  /** Latest 20 failed runs. */
  recentFailedRuns: FailedRunItem[];
  /** Latest 30 failed step attempts. */
  recentFailedSteps: FailedStepItem[];
}

/* ------------------------------------------------------------------ */
/* Schedule                                                            */
/* ------------------------------------------------------------------ */

export type ScheduleEngineState =
  | {
      available: true;
      weekly: EngineSchedule | null;
      gscSync: EngineSchedule | null;
      /** pg-boss state matches the workspace settings. */
      inSync: boolean;
    }
  | { available: false; weekly: null; gscSync: null; inSync: null };

/** GET /workspaces/:ws/schedule (cron in UTC). */
export interface ScheduleInfo {
  workspaceId: string;
  timezone: string;
  enabled: boolean;
  cron: string;
  maxRuns: number;
  /** Next weekly tick; null when disabled. */
  nextRunAt: string | null;
  /** Daily live GSC sync (enabled in live_oauth mode). */
  gscSync: { enabled: boolean; cron: string | null; nextRunAt: string | null };
  engine: ScheduleEngineState;
  recentScheduledRuns: { id: string; state: RunState; createdAt: string; pageId: string; path: string }[];
}

/* ------------------------------------------------------------------ */
/* CMS + API health                                                    */
/* ------------------------------------------------------------------ */

export interface CmsAdapterHealth {
  adapterType: CmsAdapterType;
  /** "local" | "remote" (github_pr), "signed_webhook" (webhook), "unknown" when the check threw. */
  mode: string;
  ok: boolean;
  details: Record<string, unknown>;
  error?: string;
}

/** GET /workspaces/:ws/cms/health */
export interface CmsHealthReport {
  queueAvailable?: boolean;
  workspaceId: string;
  activeAdapter: CmsAdapterType;
  /** The active adapter is healthy. */
  ok: boolean;
  adapters: CmsAdapterHealth[];
}

/** GET /health (answers 503 when the database is down). */
export interface ApiHealth {
  status: "ok" | "degraded";
  version: string;
  time: string;
  uptimeSec: number;
  db: { ok: boolean; latencyMs: number; error?: string };
  worker: {
    enabled: boolean;
    started?: boolean;
    workersRunning?: boolean;
    schema?: string;
    queues?: Record<QueueName, QueueCounts>;
    /** Number of pg-boss schedules. */
    schedules?: number;
    /** Number of dead-lettered jobs. */
    deadLetters?: number;
    error?: string;
    note?: string;
  };
  llm: {
    provider: string | null;
    selection: string;
    readiness: {
      provider: string | null;
      status: "ready" | "unavailable" | "unverified";
      executableAvailable: boolean | null;
      authentication: "configured" | "missing" | "unknown" | "not_required";
      detail: string;
    };
  };
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

export interface SettingsPatch {
  gscAutoSync?: boolean;
  name?: string;
  sitemapUrl?: string | null;
  github?: GithubTarget;
  cooldownDays?: number;
  /** Max fraction of the page a refresh may change, (0, 1]. */
  diffBudget?: number;
  cmsAdapter?: CmsAdapterType;
  /** null = the built-in loopback receiver. */
  webhookUrl?: string | null;
  scheduleEnabled?: boolean;
  /** 5-field cron, UTC. */
  scheduleCron?: string;
  scheduleMaxRuns?: number;
  gscMode?: GscSource;
}

/** POST /workspaces/:ws/crawl (202). */
export interface CrawlStarted {
  workspaceId: string;
  /** null when an identical crawl was already queued. */
  jobId: string | null;
  queued: boolean;
  scope: "urls" | "sitemap";
  /** Normalized URLs when scope is "urls". */
  urls: string[] | null;
}

export interface RefreshStartedRun {
  runId: string;
  jobId: string | null;
  pageId: string;
  url: string;
  priority: { score: number | null; excluded: boolean; exclusionReasons: string[] } | null;
}

export interface RefreshStartQuery {
  pageId?: string;
  /** With pageId only: bypass the publish cooldown. */
  overrideCooldown?: boolean;
  /** Without pageId: start runs for the prioritizer's top `limit` (1-5, default 1). */
  limit?: number;
}

/** POST /workspaces/:ws/refresh (202). */
export interface RefreshStarted {
  workspaceId: string;
  trigger: "manual";
  started: RefreshStartedRun[];
  /** Candidates skipped because a run is already active on the page. */
  skipped: { pageId: string; url: string; reasons: string[] }[];
  warnings: string[];
}
