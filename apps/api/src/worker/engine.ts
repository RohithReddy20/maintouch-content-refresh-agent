/**
 * Durable workflow engine (spec §2.2): pg-boss jobs advance the Postgres-persisted refresh-run state machine.
 *
 * - One `refresh-advance` job = one step. The handler reads `refresh_runs.state`, runs
 *   `REFRESH_STEPS[resumableNextStep(state)]`, then enqueues the next advance job unless the run is resting
 *   (`awaiting_approval` or terminal). Nothing about a run lives in this process's memory.
 * - `awaiting_approval` holds no job and no timer; `requestPublish` is the only way forward.
 * - Step failures: runStep retries in-process with exponential backoff and dead-letters the run (`failed`, with the
 *   failed run_steps rows as the record). A NonRetryableError completes the job without a pg-boss retry. Retryable
 *   infrastructure errors that escape a step are retried by pg-boss (retryLimit / retryBackoff) and, once retries
 *   are exhausted, the run is marked failed and the job is copied to the `refresh-dead` queue.
 * - Crash-safe resume: `start()` (and a pg-boss schedule every 10 minutes) re-enqueues every run that is mid-flight
 *   but holds no job; runStep marks attempts left `running` by a dead process as abandoned.
 * - Weekly scheduler: one pg-boss schedule per opted-in workspace (key = workspaceId) driven by
 *   `workspaces.schedule_enabled / schedule_cron`; each tick starts up to `schedule_max_runs` runs.
 */
import { DailyCallLimitError, getCallLimit } from "../llm/call-limit.js";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { fromDrizzle, PgBoss, type JobWithMetadata, type Schedule, type WorkOptions } from "pg-boss";
import type { RunState } from "@maintouch/shared";
import { archivedWebsite, requireActive } from "../db/activity.js";
import { DEFAULT_DATABASE_URL, type Db } from "../db/client.js";
import { cmsPublications, pages, refreshRuns, workspaces, type CmsAdapterType } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { PoliteFetcher, type PoliteFetcherOptions } from "../crawler/fetcher.js";
import { createAnswerEngines } from "../llm/index.js";
import { DbLedgerSink } from "../llm/ledger.js";
import type { AnswerEngine, LlmProvider } from "../llm/types.js";
import { resolveGitHubTarget } from "../cms/github-target.js";
import { runAeoProbeJob } from "../aeo/jobs.js";
import { loadActiveProfile } from "../refresh/context.js";
import { prioritizeCandidates } from "../prioritize/prioritize.js";
import { REFRESH_STEPS, type PipelineDeps, type PublishRunFn, type RefreshStepFn } from "../refresh/pipeline.js";
import {
  createRefreshRun,
  errorText,
  findResumableRuns,
  getRun,
  isResting,
  isRetryable,
  isTerminal,
  ledgerCostForRun,
  NonRetryableError,
  resumableNextStep,
  RunLockError,
  StaleRunStateError,
  transition,
  type DbExecutor,
  type CreateRefreshRunInput,
  type RefreshRunRow,
  type RefreshStepName,
} from "../refresh/state-machine.js";
import { recrawlUrl, runCrawlJob, validateCrawlUrls, type CrawlJobResult } from "./crawl.js";
import { initializeWorkspace } from "../onboarding/service.js";
import { latestAeoBatchId, pagePriority } from "./priority.js";
import {
  ALL_QUEUES,
  DEFAULT_JOB_RETRY,
  GSC_SYNC_CRON,
  QUEUES,
  queueDefinitions,
  RESUME_CRON,
  RESUME_SCHEDULE_KEY,
  type AdvanceJobData,
  type AeoProbeJobData,
  type CrawlJobData,
  type GscSyncJobData,
  type JobRetryPolicy,
  type QueueName,
  type WeeklyJobData,
} from "./queues.js";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export interface PublishPreconditionsResult {
  unfinished?: import("../publish/service.js").PublishPreconditions["unfinished"];
  ok: boolean;
  problems: string[];
  revisionHash: string | null;
  approved: number;
  pending: number;
}
export type PublishPreconditionsFn = (db: DbExecutor, runId: string) => Promise<PublishPreconditionsResult>;

/** B's publish service, loaded on first use (keeps the engine importable without the CMS adapters loaded). */
async function publishService() {
  return import("../publish/service.js");
}

export interface EngineOptions {
  db: Db;
  llm: LlmProvider;
  /** Optional injected answer engines. Production uses the same configured provider and cost ledger as the CLI. */
  answerEngines?: AnswerEngine[];
  /** Default DATABASE_URL (then the local maintouch DB). */
  connectionString?: string;
  /** pg-boss schema, default PGBOSS_SCHEMA ?? "pgboss". Tests use an isolated `pgboss_test_<random>`. */
  schema?: string;
  /** recrawl, clock, log, stepOptions (+ publishRun) for every step. */
  pipelineDeps?: PipelineDeps;
  /** Default true. false = API-only process: can enqueue / schedule / publish-request, runs no handlers. */
  runWorkers?: boolean;
  /** Publish implementation (default: publishRun from src/publish/service.ts). */
  publishRun?: PublishRunFn;
  /** Publish gate (default: publishPreconditions from src/publish/service.ts). */
  publishPreconditions?: PublishPreconditionsFn;
  /** Handler for the gsc-sync queue (C's syncLiveGsc), injected to keep the modules decoupled. */
  gscSync?: (db: Db, workspaceId: string, expectedVersion: number) => Promise<unknown>;
  /**
   * Restrict resume sweeps and schedule reconciliation to these workspaces (default: all). Tests set it so an
   * engine never touches runs or schedules that belong to other workspaces (e.g. the seeded demo workspace).
   */
  workspaceIds?: string[];
  /** Override individual step functions (custom pipelines / fault injection). Defaults to REFRESH_STEPS. */
  steps?: Partial<Record<RefreshStepName, RefreshStepFn>>;
  /** pg-boss retry policy for escaped infrastructure errors (default retryLimit 3, exponential backoff). */
  jobRetry?: Partial<JobRetryPolicy>;
  /** Worker poll interval in seconds (pg-boss minimum 0.5; default 2). */
  pollingIntervalSeconds?: number;
  /** Concurrent advance jobs per process (default 2). Steps of ONE run never overlap (stately queue). */
  concurrency?: number;
  /** PoliteFetcher options for crawl jobs and stale-snapshot recrawls (defaults are the polite M1 settings). */
  crawlFetcherOptions?: PoliteFetcherOptions;
  /** pg-boss connection pool size (default 4). */
  poolSize?: number;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

export interface WeeklyTickResult {
  workspaceId: string;
  at: string;
  /** Editorial pages the prioritizer ranked. */
  candidates: number;
  started: { runId: string; pageId: string; url: string }[];
  skipped: { pageId: string; url: string; reasons: string[] }[];
  /** e.g. no AEO batch yet, prioritizer warnings. */
  warnings: string[];
}

export interface RequestPublishResult {
  runId: string;
  /** Advance job that will execute the publish step (null when one was already queued or nothing is left to do). */
  jobId: string | null;
  /** `runId:revisionHash:adapterType` of the publication (null when unknown). */
  idempotencyKey: string | null;
  state: RunState;
  /** True when a publish had already been requested earlier (state publishing/published): nothing new was started. */
  alreadyPublished: boolean;
}

export interface QueueCounts {
  /** created + retry */
  queued: number;
  active: number;
  failed: number;
  completed: number;
  retry: number;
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

export interface EngineScheduleInfo {
  queue: string;
  key: string;
  cron: string;
  timezone: string;
  workspaceId: string | null;
  updatedAt: string;
}

export interface EngineStatus {
  checkedAt: string;
  started: boolean;
  workersRunning: boolean;
  schema: string;
  /** Counts are global unless a workspace was given (then: jobs whose run / payload belongs to it). */
  queues: Record<QueueName, QueueCounts>;
  schedules: EngineScheduleInfo[];
  deadLetters: DeadLetterJob[];
}

export interface ScheduleSyncResult {
  scheduled: { queue: string; key: string; cron: string }[];
  unscheduled: { queue: string; key: string }[];
  errors: { queue: string; key: string; error: string }[];
}

/** requestPublish refusals, with the HTTP status the API should map them to. */
export class PublishRequestError extends NonRetryableError {
  constructor(
    readonly status: 404 | 409 | 422,
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

/** work() options whose handlers receive JobWithMetadata (retryCount + retryLimit drive dead-lettering). */
type WithMetadata = WorkOptions & { includeMetadata: true };

type AdvanceOutcome =
  | { runId: string | null; skipped: string }
  | { runId: string; from: RunState; to: RunState; nextJobId: string | null; failed?: string; lostRace?: boolean };

function errorMessageOf(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === "string") return output;
  if (typeof output === "object" && "message" in output && typeof (output as { message: unknown }).message === "string") {
    return (output as { message: string }).message;
  }
  return JSON.stringify(output);
}

function emptyCounts(): Record<QueueName, QueueCounts> {
  return Object.fromEntries(
    ALL_QUEUES.map((q) => [q, { queued: 0, active: 0, failed: 0, completed: 0, retry: 0 }]),
  ) as Record<QueueName, QueueCounts>;
}

export class WorkflowEngine {
  readonly schema: string;
  private readonly db: Db;
  private readonly llm: LlmProvider;
  private answerEngines?: AnswerEngine[];
  private readonly connectionString: string;
  private readonly runWorkers: boolean;
  private readonly steps: Record<RefreshStepName, RefreshStepFn>;
  private readonly retry: JobRetryPolicy;
  private readonly injectedPreconditions: PublishPreconditionsFn | undefined;
  private readonly log: (message: string, data?: Record<string, unknown>) => void;
  private boss: PgBoss | null = null;
  private workersRunning = false;
  private recrawlFetcher: PoliteFetcher | null = null;

  constructor(private readonly opts: EngineOptions) {
    this.db = opts.db;
    this.llm = opts.llm;
    this.connectionString = opts.connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
    this.schema = opts.schema ?? process.env.PGBOSS_SCHEMA ?? "pgboss";
    this.runWorkers = opts.runWorkers ?? true;
    this.steps = { ...REFRESH_STEPS, ...opts.steps };
    this.retry = { ...DEFAULT_JOB_RETRY, ...opts.jobRetry };
    this.injectedPreconditions = opts.publishPreconditions;
    this.log = opts.log ?? ((message, data) => console.log(`[worker] ${message}${data ? ` ${JSON.stringify(data)}` : ""}`));
  }

  get started(): boolean {
    return this.boss !== null;
  }

  /** The underlying pg-boss instance (null until start()). */
  get pgBoss(): PgBoss | null {
    return this.boss;
  }

  /* ---------------- lifecycle ---------------- */

  /** boss.start → createQueue(s) → work handlers → syncSchedules() → resumeSweep(). */
  async start(): Promise<void> {
    if (this.boss) return;
    const boss = new PgBoss({
      connectionString: this.connectionString,
      schema: this.schema,
      application_name: this.runWorkers ? "maintouch-worker" : "maintouch-api",
      max: this.opts.poolSize ?? 4,
      schedule: this.runWorkers,
      supervise: this.runWorkers,
    });
    boss.on("error", (err) => this.log(`pg-boss error: ${err.message}`));
    await boss.start();
    this.boss = boss;
    try {
      await this.ensureQueues(boss);
      if (this.runWorkers) {
        await this.registerWorkers(boss);
        await boss.schedule(QUEUES.resume, RESUME_CRON, {}, { key: RESUME_SCHEDULE_KEY, tz: "UTC" });
      }
      await this.syncSchedules();
      const { enqueued } = await this.resumeSweep();
      if (enqueued.length) this.log(`resume sweep re-enqueued ${enqueued.length} run(s)`, { runIds: enqueued });
    } catch (err) {
      await this.stop({ graceful: false });
      throw err;
    }
  }

  /** Stops workers (graceful: waits up to timeoutMs for in-flight steps) and closes the pg-boss pool. */
  async stop(opts: { graceful?: boolean; timeoutMs?: number } = {}): Promise<void> {
    const boss = this.boss;
    if (!boss) return;
    this.workersRunning = false;
    try {
      await boss.stop({ graceful: opts.graceful ?? true, timeout: opts.timeoutMs ?? 30_000, close: true });
    } finally {
      this.boss = null;
    }
  }

  private async publishPreconditions(db: DbExecutor, runId: string): Promise<PublishPreconditionsResult> {
    if (this.injectedPreconditions) return this.injectedPreconditions(db, runId);
    return (await publishService()).publishPreconditions(db, runId);
  }

  private requireBoss(): PgBoss {
    if (!this.boss) throw new Error("WorkflowEngine is not started (call start() first)");
    return this.boss;
  }

  private async ensureQueues(boss: PgBoss): Promise<void> {
    for (const def of queueDefinitions(this.retry)) {
      await boss.createQueue(def.name, def.options);
      // createQueue is insert-if-absent: re-apply retry/expiry/dead-letter settings so config changes take effect.
      const { policy: _policy, ...updatable } = def.options;
      await boss.updateQueue(def.name, updatable);
    }
  }

  private async registerWorkers(boss: PgBoss): Promise<void> {
    const pollingIntervalSeconds = Math.max(0.5, this.opts.pollingIntervalSeconds ?? 2);
    await boss.work<AdvanceJobData, unknown, WithMetadata>(
      QUEUES.advance,
      { includeMetadata: true, localConcurrency: Math.max(1, this.opts.concurrency ?? 2), pollingIntervalSeconds },
      async (jobs) => {
        const out: AdvanceOutcome[] = [];
        for (const job of jobs) out.push(await this.onAdvance(job));
        return out.length === 1 ? out[0] : out;
      },
    );
    await boss.work<CrawlJobData, unknown, WithMetadata>(
      QUEUES.crawl,
      { includeMetadata: true, localConcurrency: 1, pollingIntervalSeconds },
      async (jobs) => {
        const out: unknown[] = [];
        for (const job of jobs) {
          await requireActive(this.db, job.data.workspaceId);
          if (job.data.initialize) {
            const fetcher = new PoliteFetcher(this.opts.crawlFetcherOptions);
            out.push(await initializeWorkspace(this.db, this.llm, job.data.workspaceId, { sourceIds: job.data.sourceIds, fetcher, log: this.log }));
          } else {
            out.push(await this.onCrawl(job));
          }
        }
        return out.length === 1 ? out[0] : out;
      },
    );
    await boss.work<AeoProbeJobData>(QUEUES.aeoProbe, { pollingIntervalSeconds }, async ([job]) => {
      if (!job) return;
      try {
        await requireActive(this.db, job.data.workspaceId);
        return await runAeoProbeJob(this.db, this.llm, this.probeEngines(), job.data, this.log);
      } catch (err) {
        if (err instanceof DailyCallLimitError) return { message: err.message };
        throw err;
      }
    });
    await boss.work<WeeklyJobData, unknown, WithMetadata>(QUEUES.weekly, { includeMetadata: true, pollingIntervalSeconds }, async (jobs) => {
      const out: unknown[] = [];
      for (const job of jobs) out.push(await this.onWeekly(job));
      return out.length === 1 ? out[0] : out;
    });
    await boss.work(QUEUES.resume, { pollingIntervalSeconds }, async () => this.resumeSweep());
    if (this.opts.gscSync) {
      const gscSync = this.opts.gscSync;
      await boss.work<GscSyncJobData, unknown, WithMetadata>(QUEUES.gscSync, { includeMetadata: true, pollingIntervalSeconds }, async (jobs) => {
        const out: unknown[] = [];
        for (const job of jobs) {
          try {
            const [site] = await this.db.select({ archived: workspaces.archivedAt, version: workspaces.gscConnectionVersion })
              .from(workspaces).where(eq(workspaces.id, job.data.workspaceId));
            if (!site || site.archived || (job.data.connectionVersion ?? 0) !== site.version) {
              out.push({ skipped: "connection changed" });
              continue;
            }
            out.push(await gscSync(this.db, job.data.workspaceId, site.version));
          } catch (err) {
            await this.emitJob(job.data.workspaceId, QUEUES.gscSync, job.id, "failed", errorText(err));
            throw err;
          }
        }
        return out.length === 1 ? out[0] : out;
      });
    }
    this.workersRunning = true;
  }

  /* ---------------- enqueueing ---------------- */

  /**
   * Queue one advance step for a run. singletonKey = runId on a stately queue: at most one queued job per run
   * (returns null when one is already waiting), and never two steps of the same run executing at once.
   * Pass a pg-boss `db` (fromDrizzle(tx, sql)) to enqueue inside the caller's transaction.
   */
  async enqueueAdvance(runId: string, opts: { db?: ReturnType<typeof fromDrizzle> } = {}): Promise<string | null> {
    const boss = this.requireBoss();
    return boss.send(QUEUES.advance, { runId } satisfies AdvanceJobData, {
      singletonKey: runId,
      ...(opts.db ? { db: opts.db } : {}),
    });
  }

  /**
   * Manual (or scheduled) refresh of one page: prioritizer breakdown for that page (null when unavailable),
   * createRefreshRun (per-page run lock → RunLockError), persisted cooldown override, then the first advance job.
   */
  async createManualRun(input: {
    workspaceId: string;
    pageId: string;
    overrideCooldown?: boolean;
    trigger?: "manual" | "schedule";
  }): Promise<{ runId: string; jobId: string | null }> {
    this.requireBoss();
    const trigger = input.trigger ?? "manual";
    const overrideCooldown = input.overrideCooldown ?? false;
    if (overrideCooldown && trigger !== "manual") {
      throw new NonRetryableError("cooldown override is only allowed on manually triggered runs");
    }
    const priority = await pagePriority(this.db, input.workspaceId, input.pageId, { now: this.opts.pipelineDeps?.now, overrideCooldown });
    return this.createQueuedRun({
      workspaceId: input.workspaceId,
      pageId: input.pageId,
      trigger,
      priorityScore: priority?.score ?? null,
      priorityBreakdown: priority?.breakdown ?? null,
      cooldownOverride: overrideCooldown,
    });
  }

  /** Atomically publish the new run and its first job so a lost enqueue cannot leave a surprise run for a later sweep. */
  private async createQueuedRun(input: CreateRefreshRunInput) {
    return this.db.transaction(async (tx) => {
      const runId = await createRefreshRun(tx, input);
      const jobId = await this.enqueueAdvance(runId, { db: fromDrizzle(tx, sql) });
      if (!jobId) throw new Error("Could not queue the new refresh run");
      return { runId, jobId };
    });
  }

  /**
   * The approval gate's exit: checks publishPreconditions and moves `awaiting_approval → publishing` (setting
   * publishAdapter) and queues the publish step — all in ONE transaction with the run row locked, so concurrent
   * calls serialize. Safe to repeat: a run already publishing/published gets no new transition and no new
   * publication (`alreadyPublished: true`); a run still publishing just has its advance job ensured.
   * Throws PublishRequestError (404 unknown run, 409 wrong state, 422 failed preconditions).
   */
  async requestPublish(runId: string, opts: { adapterType?: CmsAdapterType; previewToken?: string; resolvedBranch?: string; leaveOutUnfinished?: boolean } = {}): Promise<RequestPublishResult> {
    this.requireBoss();
    return this.db.transaction(async (tx) => {
      const [run] = await tx.select().from(refreshRuns).where(eq(refreshRuns.id, runId)).for("update");
      if (!run) throw new PublishRequestError(404, `refresh run ${runId} not found`);
      const bossDb = fromDrizzle(tx, sql);

      if (run.state === "publishing" || run.state === "published") {
        const [pub] = await tx
          .select({ idempotencyKey: cmsPublications.idempotencyKey })
          .from(cmsPublications)
          .where(eq(cmsPublications.refreshRunId, runId))
          .orderBy(desc(cmsPublications.createdAt))
          .limit(1);
        let idempotencyKey = pub?.idempotencyKey ?? null;
        let jobId: string | null = null;
        if (run.state === "publishing") {
          if (!idempotencyKey && run.publishAdapter) {
            const pre = await this.publishPreconditions(tx, runId);
            if (pre.revisionHash) {
              idempotencyKey = (await publishService()).idempotencyKeyFor(runId, pre.revisionHash, run.publishAdapter);
            }
          }
          jobId = await this.enqueueAdvance(runId, { db: bossDb });
        }
        return { runId, jobId, idempotencyKey, state: run.state, alreadyPublished: true };
      }
      if (run.state !== "awaiting_approval") {
        throw new PublishRequestError(409, `refresh run ${runId} is "${run.state}"; only awaiting_approval runs can be published`);
      }

      // Serialize current rules and fact decisions with the last check and queue transition.
      const [ws] = await tx.select({ archivedAt: workspaces.archivedAt, cmsAdapter: workspaces.cmsAdapter, githubTarget: workspaces.githubTarget, webhookUrl: workspaces.webhookUrl })
        .from(workspaces).where(eq(workspaces.id, run.workspaceId)).for("share");
      if (!ws) throw new PublishRequestError(404, `workspace ${run.workspaceId} not found`);
      if (ws.archivedAt) throw archivedWebsite();
      await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, run.pageId)).for("share");
      const pre = await this.publishPreconditions(tx, runId);
      if (!pre.ok || !pre.revisionHash) {
        throw new PublishRequestError(
          422,
          `refresh run ${runId} is not publishable: ${pre.problems.join("; ") || "no revision to publish"}`,
          pre.problems,
        );
      }
      if (pre.pending && (!opts.leaveOutUnfinished || !opts.previewToken || pre.unfinished?.length !== pre.pending)) {
        throw new PublishRequestError(409, "Review the unfinished edits or confirm in the preview that you want to leave them out.");
      }
      const adapterType = opts.adapterType ?? ws.cmsAdapter;
      const service = await publishService();
      const idempotencyKey = service.idempotencyKeyFor(runId, pre.revisionHash, adapterType);
      if (opts.previewToken && opts.previewToken !== service.previewToken(idempotencyKey, ws, adapterType, opts.resolvedBranch, pre.unfinished)) {
        throw new PublishRequestError(409, "The destination or edits changed. Reopen the preview before publishing.");
      }
      const omittedHunkIds = pre.unfinished?.map(edit => edit.id) ?? [];
      if (adapterType === "github_pr") {
        const target = resolveGitHubTarget(ws.githubTarget);
        if (target.mode === "remote" && !target.baseBranch && opts.previewToken && opts.resolvedBranch) {
          target.baseBranch = opts.resolvedBranch;
        }
        if (target.mode === "remote" && !process.env.GITHUB_TOKEN?.trim() && !this.opts.publishRun && !this.opts.pipelineDeps?.publishRun) {
          throw new PublishRequestError(422, "Configure the server GITHUB_TOKEN before publishing to this workspace's GitHub repository.");
        }
        // Freeze the reviewer-approved destination before the worker can observe new workspace settings.
        await tx.insert(cmsPublications).values({
          refreshRunId: runId, pageId: run.pageId, adapterType, idempotencyKey, revisionHash: pre.revisionHash,
          status: "pending", payload: { githubTarget: target, omittedHunkIds },
        }).onConflictDoNothing({ target: cmsPublications.idempotencyKey });
      } else {
        await tx.insert(cmsPublications).values({
          refreshRunId: runId, pageId: run.pageId, adapterType, idempotencyKey, revisionHash: pre.revisionHash,
          status: "pending", payload: { webhookBinding: service.webhookBinding(ws), omittedHunkIds },
        }).onConflictDoNothing({ target: cmsPublications.idempotencyKey });
      }
      await transition(tx, runId, "awaiting_approval", "publishing", { publishAdapter: adapterType });
      const jobId = await this.enqueueAdvance(runId, { db: bossDb });
      return {
        runId,
        jobId,
        idempotencyKey,
        state: "publishing" as const,
        alreadyPublished: false,
      };
    });
  }

  /** Queue a polite crawl of the whole sitemap (no urls) or of specific on-site URLs. Crawls of one site never overlap. */
  async enqueueCrawl(workspaceId: string, opts: { urls?: string[] } = {}): Promise<string | null> {
    const boss = this.requireBoss();
    const urls = opts.urls?.length ? await validateCrawlUrls(this.db, workspaceId, opts.urls) : undefined;
    return this.db.transaction(async (tx) => {
      const [ws] = await tx.select({ id: workspaces.id, archivedAt: workspaces.archivedAt }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
      if (ws?.archivedAt) throw archivedWebsite();
      if (!ws) throw new NonRetryableError(`workspace ${workspaceId} not found`);
      const db = fromDrizzle(tx, sql);
      if (!urls) {
        // A setup retry can skip the crawl entirely when it resumes brand extraction.
        const queued = await boss.findJobs<CrawlJobData>(QUEUES.crawl, { key: workspaceId, queued: true, db });
        const full = queued.find((j) => !j.data.initialize && !j.data.urls?.length);
        if (full) return full.id;
      }
      const data: CrawlJobData = urls ? { workspaceId, urls } : { workspaceId };
      const jobId = await boss.send(QUEUES.crawl, data, { singletonKey: workspaceId, db });
      if (jobId) await emitEvent(tx, { type: "job", workspaceId, queue: QUEUES.crawl, jobId, status: "queued" });
      return jobId;
    });
  }

  /** The caller holds the workspace row lock and enqueues in the same transaction as workspace creation. */
  async enqueueOnboarding(workspaceId: string, tx: DbExecutor, sourceIds?: string[]): Promise<string> {
    await requireActive(tx, workspaceId);
    const id = await this.requireBoss().send(QUEUES.crawl, { workspaceId, initialize: true, sourceIds } satisfies CrawlJobData, {
      // Retrying an extraction can duplicate model usage. Let the operator decide.
      ...(sourceIds ? { retryLimit: 0 } : {}),
      singletonKey: workspaceId,
      db: fromDrizzle(tx, sql),
    });
    if (!id) throw new Error("Could not queue website setup");
    return id;
  }

  probeEngines(): AnswerEngine[] {
    this.answerEngines ??= this.opts.answerEngines ?? createAnswerEngines({ ledger: new DbLedgerSink(this.db) });
    return this.answerEngines;
  }

  async enqueueAeoProbe(data: AeoProbeJobData, tx: DbExecutor): Promise<string> {
    await requireActive(tx, data.workspaceId);
    const id = await this.requireBoss().send(QUEUES.aeoProbe, data, {
      singletonKey: data.workspaceId, db: fromDrizzle(tx, sql),
    });
    if (!id) throw new Error("Could not queue visibility check");
    return id;
  }

  /** Queue a live GSC sync for a workspace (handled only by an engine constructed with `gscSync`). */
  async enqueueGscSync(workspaceId: string): Promise<string | null> {
    const boss = this.requireBoss();
    const [site] = await this.db.select({ archivedAt: workspaces.archivedAt, connectionVersion: workspaces.gscConnectionVersion }).from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!site) throw new NonRetryableError("Website unavailable.");
    if (site.archivedAt) throw archivedWebsite();
    const jobId = await boss.send(QUEUES.gscSync, { workspaceId, connectionVersion: site.connectionVersion } satisfies GscSyncJobData,
      { singletonKey: `${workspaceId}:${site.connectionVersion}` });
    if (jobId) await this.emitJob(workspaceId, QUEUES.gscSync, jobId, "queued");
    return jobId;
  }

  /* ---------------- scheduler ---------------- */

  /**
   * One weekly tick (also the `workspace-weekly` job handler): rank candidates with the prioritizer on the latest
   * AEO batch, start up to `schedule_max_runs` runs (trigger "schedule"), and report every page passed over with
   * its reasons (cooldown, lock, active run / run lock, cannibalization cluster). The per-page run lock in
   * createRefreshRun guarantees two overlapping ticks never start two runs for one page.
   */
  async runWeeklyTick(workspaceId: string, now: Date = new Date()): Promise<WeeklyTickResult> {
    this.requireBoss();
    const [ws] = await this.db
      .select({ id: workspaces.id, scheduleMaxRuns: workspaces.scheduleMaxRuns, archivedAt: workspaces.archivedAt })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!ws) throw new NonRetryableError(`workspace ${workspaceId} not found`);
    if (ws.archivedAt) throw archivedWebsite();
    const result: WeeklyTickResult = { workspaceId, at: now.toISOString(), candidates: 0, started: [], skipped: [], warnings: [] };
    if (!await loadActiveProfile(this.db, workspaceId)) {
      result.warnings.push("Finish website setup before running a scheduled refresh.");
      return result;
    }
    const batchId = await latestAeoBatchId(this.db, workspaceId);
    const ranking = await prioritizeCandidates(this.db, workspaceId, { batchId, limit: Math.max(0, ws.scheduleMaxRuns), now });
    result.candidates = ranking.ranked.length;
    result.warnings.push(...ranking.warnings);
    for (const r of ranking.ranked) {
      if (r.breakdown.excluded) result.skipped.push({ pageId: r.pageId, url: r.url, reasons: [...r.breakdown.exclusionReasons] });
    }
    const { limit, used } = await getCallLimit(this.db, workspaceId);
    for (const sel of ranking.selected) {
      if (limit !== null && used + result.started.length >= limit) {
        result.skipped.push({ pageId: sel.pageId, url: sel.url, reasons: ["daily_call_limit"] });
        continue;
      }
      let runId: string;
      try {
        ({ runId } = await this.createQueuedRun({
          workspaceId,
          pageId: sel.pageId,
          trigger: "schedule",
          priorityScore: sel.score,
          priorityBreakdown: sel.breakdown,
        }));
      } catch (err) {
        if (!(err instanceof RunLockError)) throw err;
        result.skipped.push({ pageId: sel.pageId, url: sel.url, reasons: [`run_lock:${err.message}`] });
        continue;
      }
      result.started.push({ runId, pageId: sel.pageId, url: sel.url });
    }
    this.log(`weekly tick ${workspaceId.slice(0, 8)}: started ${result.started.length}, skipped ${result.skipped.length}`);
    return result;
  }

  /**
   * Reconcile pg-boss schedules with the workspaces table: a weekly schedule (key = workspaceId, cron =
   * schedule_cron, UTC) for every schedule_enabled workspace, a daily gsc-sync for live_oauth workspaces, and
   * unschedule everything else (disabled or deleted workspaces). Idempotent.
   */
  async syncSchedules(): Promise<ScheduleSyncResult> {
    const boss = this.requireBoss();
    const scope = this.opts.workspaceIds;
    const rows = await this.db
      .select({
        id: workspaces.id,
        scheduleEnabled: workspaces.scheduleEnabled,
        activityVersion: workspaces.activityVersion,
        archivedAt: workspaces.archivedAt,
        scheduleCron: workspaces.scheduleCron,
        gscMode: workspaces.gscMode,
        gscVersion: workspaces.gscConnectionVersion,
        syncReady: sql<boolean>`${workspaces.gscAutoSync} and ${workspaces.gscRefreshTokenEnc} is not null and ${workspaces.gscPropertyUrl} is not null`,
      })
      .from(workspaces)
      .where(scope ? (scope.length ? inArray(workspaces.id, scope) : sql`false`) : undefined);
    const versions = new Map(rows.map(r => [r.id, r]));
    const wanted: Record<string, Map<string, string>> = {
      [QUEUES.weekly]: new Map(rows.filter((r) => !r.archivedAt && r.scheduleEnabled).map((r) => [r.id, r.scheduleCron])),
      [QUEUES.gscSync]: new Map(rows.filter((r) => !r.archivedAt && r.gscMode === "live_oauth" && r.syncReady).map((r) => [r.id, GSC_SYNC_CRON])),
    };
    const inScope = (key: string) => !scope || scope.includes(key);
    const res: ScheduleSyncResult = { scheduled: [], unscheduled: [], errors: [] };
    for (const queue of [QUEUES.weekly, QUEUES.gscSync] as const) {
      const existing = new Map((await boss.getSchedules(queue)).map((s) => [s.key, s]));
      for (const [key, cron] of wanted[queue] ?? new Map<string, string>()) {
        const prev = existing.get(key);
        const site = versions.get(key)!;
        const sync = queue === QUEUES.gscSync;
        const version = sync ? site.gscVersion : site.activityVersion;
        const previousVersion = sync ? (prev?.data as GscSyncJobData | undefined)?.connectionVersion
          : (prev?.data as WeeklyJobData | undefined)?.activityVersion ?? 0;
        if (prev && prev.cron === cron && (prev.timezone ?? "UTC") === "UTC" && previousVersion === version) continue;
        const data = sync ? { workspaceId: key, connectionVersion: version } : { workspaceId: key, activityVersion: version };
        try {
          await boss.schedule(queue, cron, data, {
            key,
            tz: "UTC",
            singletonKey: sync ? `${key}:${version}` : key,
            ...(queue === QUEUES.weekly ? { missed: "once" as const } : {}),
          });
          res.scheduled.push({ queue, key, cron });
        } catch (err) {
          res.errors.push({ queue, key, error: errorText(err) });
          this.log(`could not schedule ${queue} for ${key} (${cron}): ${errorText(err)}`);
        }
      }
      for (const key of existing.keys()) {
        if (wanted[queue]?.has(key) || !inScope(key)) continue;
        await boss.unschedule(queue, key);
        res.unscheduled.push({ queue, key });
      }
    }
    return res;
  }

  /** findResumableRuns (in scope) → enqueueAdvance. Returns the run ids that received a new job. */
  async resumeSweep(): Promise<{ enqueued: string[] }> {
    const runs = await findResumableRuns(this.db, this.opts.workspaceIds);
    const enqueued: string[] = [];
    for (const r of runs) {
      if (await this.enqueueAdvance(r.id)) enqueued.push(r.id);
    }
    return { enqueued };
  }

  /* ---------------- observability ---------------- */

  /** Queue counts (fresh, from the pg-boss job table), schedules, dead-lettered jobs, and whether workers run. */
  async status(workspaceId?: string): Promise<EngineStatus> {
    const base: EngineStatus = {
      checkedAt: new Date().toISOString(),
      started: this.boss !== null,
      workersRunning: this.boss !== null && this.workersRunning,
      schema: this.schema,
      queues: emptyCounts(),
      schedules: [],
      deadLetters: [],
    };
    const boss = this.boss;
    if (!boss) return base;

    // A job can fail between reads. The queue totals and the matching dead letters
    // must describe one database snapshot, even while pg-boss schedules are changing.
    const counts = await this.db.transaction(async tx => {
      const counts = await tx.execute<{ name: string; state: string; n: number }>(sql`
        select j.name, j.state::text as state, count(*)::int as n
        from ${sql.identifier(this.schema)}.job j
        left join ${refreshRuns} r on r.id::text = j.data->>'runId'
        where j.name in (${sql.join(
          ALL_QUEUES.map((q) => sql`${q}`),
          sql`, `,
        )})
        ${this.workspaceFilter(workspaceId)}
        group by 1, 2`);
      base.deadLetters = await this.readDeadLetters(tx, workspaceId, 50);
      return counts;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    for (const row of counts.rows) {
      const c = base.queues[row.name as QueueName];
      if (!c) continue;
      if (row.state === "created" || row.state === "retry") c.queued += row.n;
      if (row.state === "retry") c.retry += row.n;
      if (row.state === "active") c.active += row.n;
      if (row.state === "failed") c.failed += row.n;
      if (row.state === "completed") c.completed += row.n;
    }

    const schedules: Schedule[] = (await boss.getSchedules()).filter((s) => (ALL_QUEUES as readonly string[]).includes(s.name));
    base.schedules = schedules
      .filter((s) => !workspaceId || s.key === workspaceId || s.name === QUEUES.resume)
      .map((s) => ({
        queue: s.name,
        key: s.key,
        cron: s.cron,
        timezone: s.timezone,
        workspaceId: s.name === QUEUES.resume ? null : s.key,
        updatedAt: new Date(s.updatedOn).toISOString(),
      }));
    return base;
  }

  /** Recent dead-lettered jobs (newest first) with the error that exhausted their retries. */
  async deadLetterJobs(workspaceId?: string, limit = 50): Promise<DeadLetterJob[]> {
    if (!this.boss) return [];
    return this.readDeadLetters(this.db, workspaceId, limit);
  }

  private async readDeadLetters(db: DbExecutor, workspaceId: string | undefined, limit: number): Promise<DeadLetterJob[]> {
    const res = await db.execute<{
      id: string;
      data: unknown;
      source_name: string | null;
      source_id: string | null;
      source_output: unknown;
      source_retry_count: number | null;
      created_on: Date | string;
      run_id: string | null;
      workspace_id: string | null;
    }>(sql`
      select j.id, j.data, j.source_name, j.source_id, j.source_output, j.source_retry_count, j.created_on,
             j.data->>'runId' as run_id, coalesce(j.data->>'workspaceId', r.workspace_id::text) as workspace_id
      from ${sql.identifier(this.schema)}.job j
      left join ${refreshRuns} r on r.id::text = j.data->>'runId'
      where j.name = ${QUEUES.dead}
      ${this.workspaceFilter(workspaceId)}
      order by j.created_on desc
      limit ${limit}`);
    return res.rows.map((r) => ({
      id: r.id,
      sourceQueue: r.source_name,
      sourceJobId: r.source_id,
      runId: r.run_id,
      workspaceId: r.workspace_id,
      error: errorMessageOf(r.source_output),
      retryCount: r.source_retry_count,
      deadLetteredAt: new Date(r.created_on).toISOString(),
      data: r.data,
    }));
  }

  /** Dead letters grouped by source queue — the shape computeHealth's `deadLetters` option expects. */
  async deadLetterSummary(workspaceId?: string): Promise<{ queue: string; count: number; lastError?: string }[]> {
    const jobs = await this.deadLetterJobs(workspaceId, 1000);
    const byQueue = new Map<string, { queue: string; count: number; lastError?: string }>();
    for (const j of jobs) {
      const queue = j.sourceQueue ?? QUEUES.dead;
      const entry = byQueue.get(queue) ?? { queue, count: 0 };
      entry.count += 1;
      if (entry.lastError === undefined && j.error) entry.lastError = j.error; // jobs are newest first
      byQueue.set(queue, entry);
    }
    return [...byQueue.values()];
  }

  private workspaceFilter(workspaceId: string | undefined): SQL {
    return workspaceId ? sql`and coalesce(j.data->>'workspaceId', r.workspace_id::text) = ${workspaceId}` : sql``;
  }

  /* ---------------- handlers ---------------- */

  private depsFor(run: RefreshRunRow): PipelineDeps {
    const base = this.opts.pipelineDeps ?? {};
    return {
      ...base,
      log: base.log ?? ((m, d) => this.log(m, d)),
      publishRun: this.opts.publishRun ?? base.publishRun,
      recrawl:
        base.recrawl ??
        ((url: string) => {
          this.recrawlFetcher ??= new PoliteFetcher({ ...this.opts.crawlFetcherOptions, log: (m) => this.log(m) });
          return recrawlUrl(this.db, run.workspaceId, url, this.recrawlFetcher);
        }),
    };
  }

  private async loadRun(runId: string): Promise<RefreshRunRow | null> {
    try {
      return await getRun(this.db, runId);
    } catch (err) {
      if (err instanceof NonRetryableError) return null;
      throw err;
    }
  }

  /** Executes exactly one step for the run's persisted state, then queues the next step unless the run rests. */
  private async onAdvance(job: JobWithMetadata<AdvanceJobData>): Promise<AdvanceOutcome> {
    const runId = job.data?.runId;
    if (!runId) return { runId: null, skipped: "malformed job: no runId" };
    const run = await this.loadRun(runId);
    if (!run) return { runId, skipped: "run not found (deleted?)" };
    const next = resumableNextStep(run.state);
    if (!next) return { runId, from: run.state, to: run.state, nextJobId: null };

    try {
      await this.steps[next](this.db, this.llm, runId, this.depsFor(run));
    } catch (err) {
      return this.onStepError(job, run, err);
    }
    const after = await getRun(this.db, runId);
    const nextJobId = isResting(after.state) ? null : await this.enqueueAdvance(runId);
    return { runId, from: run.state, to: after.state, nextJobId };
  }

  private async onStepError(job: JobWithMetadata<AdvanceJobData>, run: RefreshRunRow, err: unknown): Promise<AdvanceOutcome> {
    const message = errorText(err);
    const after = await this.loadRun(run.id);
    if (!after) return { runId: run.id, skipped: "run deleted mid-step" };

    if (err instanceof StaleRunStateError || (after.state !== run.state && !isTerminal(after.state))) {
      // Another worker or a human action moved the run (or the step committed its transition before failing):
      // not a failure of this job — continue from what Postgres says now.
      const nextJobId = isResting(after.state) ? null : await this.enqueueAdvance(run.id);
      return { runId: run.id, from: run.state, to: after.state, nextJobId, lostRace: true };
    }
    if (isTerminal(after.state)) {
      // runStep dead-lettered the step (retries exhausted or NonRetryableError): the failed run_steps rows and
      // refresh_runs.error are the record. Completing the job means no pg-boss retry.
      await this.emitJob(after.workspaceId, QUEUES.advance, job.id, "failed", after.error ?? message);
      return { runId: run.id, from: run.state, to: after.state, nextJobId: null, failed: after.error ?? message };
    }
    if (!isRetryable(err)) {
      // Non-retryable error outside runStep's bookkeeping: fail the run so resume sweeps don't loop on it.
      const error = `step for state "${after.state}" failed (non-retryable): ${message}`;
      await this.failRun(after, error);
      await this.emitJob(after.workspaceId, QUEUES.advance, job.id, "failed", error);
      return { runId: run.id, from: run.state, to: "failed", nextJobId: null, failed: error };
    }
    // Retryable infrastructure error escaped the step: pg-boss retries the job with backoff. On the final attempt
    // the run is failed here (best effort) and pg-boss copies the job to the dead-letter queue.
    if (job.retryCount >= job.retryLimit) {
      const error = `job ${job.id} dead-lettered to ${QUEUES.dead} after ${job.retryCount + 1} attempt(s) in state "${after.state}": ${message}`;
      await this.failRun(after, error).catch((e: unknown) => this.log(`could not mark run ${run.id} failed: ${errorText(e)}`));
    }
    await this.emitJob(after.workspaceId, QUEUES.advance, job.id, "failed", message).catch(() => undefined);
    throw err;
  }

  private async failRun(run: RefreshRunRow, error: string): Promise<void> {
    if (isResting(run.state)) return;
    try {
      await transition(this.db, run.id, run.state, "failed", { error, totalCostUsd: await ledgerCostForRun(this.db, run.id) });
    } catch (e) {
      if (!(e instanceof StaleRunStateError)) throw e;
    }
  }

  private async onCrawl(job: JobWithMetadata<CrawlJobData>): Promise<Omit<CrawlJobResult, "report"> | { failed: string }> {
    const { workspaceId, urls } = job.data;
    await emitEvent(this.db, { type: "crawl", workspaceId, status: "started" });
    try {
      const fetcher = new PoliteFetcher({ ...this.opts.crawlFetcherOptions, log: (m) => this.log(`crawl: ${m}`) });
      const res = await runCrawlJob(this.db, workspaceId, { urls, fetcher, log: (m) => this.log(`crawl ${workspaceId.slice(0, 8)}: ${m}`) });
      await emitEvent(this.db, {
        type: "crawl",
        workspaceId,
        status: "finished",
        pages: res.pages,
        ...(res.failed.length ? { error: `${res.failed.length} URL(s) failed` } : {}),
      });
      return { mode: res.mode, pages: res.pages, failed: res.failed };
    } catch (err) {
      const error = errorText(err);
      await emitEvent(this.db, { type: "crawl", workspaceId, status: "failed", error });
      await this.emitJob(workspaceId, QUEUES.crawl, job.id, "failed", error);
      if (!isRetryable(err)) return { failed: error };
      throw err;
    }
  }

  private async onWeekly(job: JobWithMetadata<WeeklyJobData>): Promise<WeeklyTickResult | { skipped: string }> {
    const { workspaceId } = job.data;
    const [ws] = await this.db.select({ enabled: workspaces.scheduleEnabled, version: workspaces.activityVersion, archived: workspaces.archivedAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!ws) return { skipped: "workspace not found" };
    if (ws.archived || (job.data.activityVersion ?? 0) !== ws.version || !ws.enabled) return { skipped: "schedule disabled for this workspace" };
    try {
      return await this.runWeeklyTick(workspaceId);
    } catch (err) {
      await this.emitJob(workspaceId, QUEUES.weekly, job.id, "failed", errorText(err));
      throw err;
    }
  }

  private async emitJob(
    workspaceId: string,
    queue: QueueName,
    jobId: string,
    status: "queued" | "failed" | "completed",
    error?: string,
  ): Promise<void> {
    await emitEvent(this.db, { type: "job", workspaceId, queue, jobId, status, ...(error ? { error } : {}) });
  }
}
