/**
 * Durable refresh-run state machine (spec §2.2).
 *
 * The run's progress lives entirely in Postgres: `refresh_runs.state` is the single source of truth and every
 * attempt of every step leaves a `run_steps` row. No step keeps anything in memory between calls, so a crashed
 * process (or an M2 pg-boss worker on another host) resumes from `refresh_runs.state` via `resumableNextStep`.
 */
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import {
  canTransition,
  TERMINAL_RUN_STATES,
  type PriorityBreakdown,
  type RunState,
} from "@maintouch/shared";
import { archivedWebsite } from "../db/activity.js";
import type * as schema from "../db/schema.js";
import { brandProfiles, llmCostLedger, pages, refreshRuns, runSteps, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";

/** Either the root db handle or a transaction — both share the query-builder surface. */
export type DbExecutor = PgDatabase<NodePgQueryResultHKT, typeof schema>;

export type RefreshRunRow = typeof refreshRuns.$inferSelect;
export type RunStepRow = typeof runSteps.$inferSelect;
export type RunTrigger = RefreshRunRow["trigger"];

/** Columns a transition may patch. `state`, ids and timestamps are owned by `transition` itself. */
export type RefreshRunPatch = Partial<
  Omit<typeof refreshRuns.$inferInsert, "id" | "workspaceId" | "pageId" | "state" | "createdAt" | "updatedAt">
>;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Errors that retrying the same step cannot fix (guards, illegal transitions, lost races). */
export class NonRetryableError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A non-terminal run already exists for the page. */
export class RunLockError extends NonRetryableError {}
/** `from → to` is not in RUN_TRANSITIONS. */
export class IllegalTransitionError extends NonRetryableError {}
/** Optimistic-concurrency miss: the run is no longer in the expected state. */
export class StaleRunStateError extends NonRetryableError {
  constructor(
    readonly runId: string,
    readonly expected: RunState,
    readonly actual: RunState | null,
  ) {
    super(`refresh run ${runId}: expected state "${expected}" but found ${actual === null ? "no such run" : `"${actual}"`}`);
  }
}
/** A pre-draft guard (lock / cooldown / run lock / exclusion / stale snapshot) is violated. */
export class GuardViolationError extends NonRetryableError {
  constructor(readonly violations: string[]) {
    super(`guard violation: ${violations.join("; ")}`);
  }
}

export function isRetryable(err: unknown): boolean {
  return !(err instanceof Error && (err as { retryable?: unknown }).retryable === false);
}

export function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? ` (cause: ${err.cause.message})` : "";
    return `${err.name}: ${err.message}${cause}`;
  }
  return String(err);
}

export function isTerminal(state: RunState): boolean {
  return TERMINAL_RUN_STATES.includes(state);
}

/** States with nothing for a worker to do: the human gate (awaiting_approval) and the terminal states. */
export function isResting(state: RunState): boolean {
  return state === "awaiting_approval" || isTerminal(state);
}

/* ------------------------------------------------------------------ */
/* Run creation (with per-page run lock)                               */
/* ------------------------------------------------------------------ */

export interface CreateRefreshRunInput {
  workspaceId: string;
  pageId: string;
  trigger: RunTrigger;
  priorityScore?: number | null;
  priorityBreakdown?: PriorityBreakdown | null;
  brandProfileId?: string | null;
  /** Explicitly bypass the page cooldown guard in prioritizeStep (manual trigger only). */
  cooldownOverride?: boolean;
}

/**
 * Inserts a run in state `queued`. Refuses (RunLockError) when a non-terminal run already exists for the page.
 * The page row is locked FOR UPDATE inside the transaction, so two concurrent callers cannot both pass the check.
 * Emits `run.created` in the same transaction (delivered on commit).
 */
export async function createRefreshRun(db: DbExecutor, input: CreateRefreshRunInput): Promise<string> {
  return db.transaction(async (tx) => {
    // Lock the workspace before the page, as the approval path does.
    const [owner] = await tx.select({ archivedAt: workspaces.archivedAt }).from(workspaces)
      .where(eq(workspaces.id, input.workspaceId)).for("share");
    if (!owner) throw new NonRetryableError(`workspace ${input.workspaceId} not found`);
    if (owner.archivedAt) throw archivedWebsite();
    const [page] = await tx
      .select({ id: pages.id, workspaceId: pages.workspaceId })
      .from(pages)
      .where(eq(pages.id, input.pageId))
      .for("update");
    if (!page) throw new NonRetryableError(`page ${input.pageId} not found`);
    if (page.workspaceId !== input.workspaceId) {
      throw new NonRetryableError(`page ${input.pageId} does not belong to workspace ${input.workspaceId}`);
    }
    if (input.brandProfileId) {
      const [profile] = await tx.select({ id: brandProfiles.id }).from(brandProfiles)
        .where(and(eq(brandProfiles.id, input.brandProfileId), eq(brandProfiles.workspaceId, input.workspaceId)));
      if (!profile) throw new NonRetryableError("The selected brand profile is unavailable in this workspace.");
    }
    const active = await tx
      .select({ id: refreshRuns.id, state: refreshRuns.state })
      .from(refreshRuns)
      .where(and(eq(refreshRuns.pageId, input.pageId), notInArray(refreshRuns.state, [...TERMINAL_RUN_STATES])))
      .limit(1);
    const existing = active[0];
    if (existing) {
      throw new RunLockError(
        `page ${input.pageId} already has a non-terminal refresh run ${existing.id} (state "${existing.state}")`,
      );
    }
    const [row] = await tx
      .insert(refreshRuns)
      .values({
        workspaceId: input.workspaceId,
        pageId: input.pageId,
        state: "queued",
        trigger: input.trigger,
        priorityScore: input.priorityScore ?? null,
        priorityBreakdown: input.priorityBreakdown ?? null,
        brandProfileId: input.brandProfileId ?? null,
        cooldownOverride: input.cooldownOverride ?? false,
      })
      .returning({ id: refreshRuns.id });
    if (!row) throw new Error("insert into refresh_runs returned no row");
    await emitEvent(tx, {
      type: "run.created",
      workspaceId: input.workspaceId,
      runId: row.id,
      pageId: input.pageId,
      trigger: input.trigger,
    });
    return row.id;
  });
}

export async function getRun(db: DbExecutor, runId: string): Promise<RefreshRunRow> {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new NonRetryableError(`refresh run ${runId} not found`);
  return run;
}

/* ------------------------------------------------------------------ */
/* Transitions (validated + optimistic concurrency)                    */
/* ------------------------------------------------------------------ */

/**
 * Moves a run `from → to`. Validates against RUN_TRANSITIONS, then
 * `UPDATE refresh_runs ... WHERE id = $run AND state = $from` — zero rows means another worker moved the run
 * (or it doesn't exist) and StaleRunStateError is thrown. Sets startedAt on first leaving `queued`,
 * completedAt on entering a terminal state, and always bumps updatedAt. Emits `run.state` on the same executor,
 * so inside a transaction the event is delivered only if the transition commits.
 */
export async function transition(
  db: DbExecutor,
  runId: string,
  from: RunState,
  to: RunState,
  patch: RefreshRunPatch = {},
): Promise<RefreshRunRow> {
  if (!canTransition(from, to)) {
    throw new IllegalTransitionError(`illegal refresh-run transition ${from} → ${to} (run ${runId})`);
  }
  const now = new Date();
  const [row] = await db
    .update(refreshRuns)
    .set({
      ...patch,
      state: to,
      updatedAt: now,
      ...(from === "queued" ? { startedAt: sql`coalesce(${refreshRuns.startedAt}, now())` } : {}),
      ...(isTerminal(to) ? { completedAt: now } : {}),
    })
    .where(and(eq(refreshRuns.id, runId), eq(refreshRuns.state, from)))
    .returning();
  if (!row) {
    const [current] = await db.select({ state: refreshRuns.state }).from(refreshRuns).where(eq(refreshRuns.id, runId));
    throw new StaleRunStateError(runId, from, current?.state ?? null);
  }
  await emitEvent(db, { type: "run.state", workspaceId: row.workspaceId, runId, from, to, error: row.error });
  return row;
}

/** Sum of llm_cost_ledger.cost_usd attributed to a run (all steps, all attempts). */
export async function ledgerCostForRun(db: DbExecutor, runId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(${llmCostLedger.costUsd}), 0)` })
    .from(llmCostLedger)
    .where(eq(llmCostLedger.refreshRunId, runId));
  return Number(row?.total ?? 0);
}

async function ledgerCostForStep(db: DbExecutor, runStepId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(${llmCostLedger.costUsd}), 0)` })
    .from(llmCostLedger)
    .where(eq(llmCostLedger.runStepId, runStepId));
  return Number(row?.total ?? 0);
}

/* ------------------------------------------------------------------ */
/* Steps: attempts, backoff, dead-letter                               */
/* ------------------------------------------------------------------ */

export interface StepContext {
  runStepId: string;
  attempt: number;
}

export interface RunStepOptions {
  /** Attempts within this invocation (default 3). */
  maxAttempts?: number;
  /** Backoff before attempt n+1 is baseDelayMs × 2^(n-1) (default 1000ms). */
  baseDelayMs?: number;
  /** Persisted on every attempt row as run_steps.input. */
  input?: unknown;
}

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BASE_DELAY_MS = 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executes one step of a run with durable bookkeeping:
 * - refuses unless the run is currently in state `step` (StaleRunStateError, run untouched);
 * - marks `running` rows left behind by a crashed process as failed ("abandoned") before starting;
 * - inserts a `running` run_steps row per attempt and finishes it `succeeded`/`failed` with output/error,
 *   duration and cost (cost = fn's costUsd, else the llm_cost_ledger sum for that run_steps row);
 *   every attempt emits `run.step` events (running, then succeeded/failed);
 * - retries retryable errors with exponential backoff;
 * - after the last failed attempt (or a NonRetryableError) transitions the run `step → failed` with the error
 *   text — the dead-letter record is the failed run_steps rows + refresh_runs.error — and rethrows.
 *
 * `fn` is expected to persist its artifacts and perform its own forward transition (atomically, in one
 * transaction) so that a crash can never leave outputs without the state change or vice versa.
 */
export async function runStep<T>(
  db: DbExecutor,
  runId: string,
  step: RunState,
  fn: (ctx: StepContext) => Promise<{ output: T; costUsd?: number }>,
  opts: RunStepOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);

  const run = await getRun(db, runId);
  if (run.state !== step) throw new StaleRunStateError(runId, step, run.state);

  await db
    .update(runSteps)
    .set({ status: "failed", error: "abandoned: process exited before this attempt finished (run resumed)", finishedAt: new Date() })
    .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, step), eq(runSteps.status, "running")));
  const [prior] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(runSteps)
    .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, step)));
  const priorAttempts = prior?.n ?? 0;

  let lastError: unknown;
  let attemptsMade = 0;
  for (let i = 1; i <= maxAttempts; i++) {
    attemptsMade = i;
    const attempt = priorAttempts + i;
    const [row] = await db
      .insert(runSteps)
      .values({ refreshRunId: runId, step, status: "running", attempt, input: opts.input ?? null })
      .returning({ id: runSteps.id });
    if (!row) throw new Error("insert into run_steps returned no row");
    const stepEvent = (status: "running" | "succeeded" | "failed") =>
      emitEvent(db, { type: "run.step", workspaceId: run.workspaceId, runId, step, status, attempt, runStepId: row.id });
    await stepEvent("running");
    const started = Date.now();

    let result: { output: T; costUsd?: number };
    try {
      result = await fn({ runStepId: row.id, attempt });
    } catch (err) {
      lastError = err;
      await db
        .update(runSteps)
        .set({
          status: "failed",
          error: errorText(err),
          finishedAt: new Date(),
          durationMs: Date.now() - started,
          costUsd: await ledgerCostForStep(db, row.id),
        })
        .where(eq(runSteps.id, row.id));
      await stepEvent("failed");
      if (!isRetryable(err) || i === maxAttempts) break;
      await sleep(baseDelayMs * 2 ** (i - 1));
      continue;
    }

    await db
      .update(runSteps)
      .set({
        status: "succeeded",
        output: (result.output ?? null) as unknown,
        finishedAt: new Date(),
        durationMs: Date.now() - started,
        costUsd: result.costUsd ?? (await ledgerCostForStep(db, row.id)),
      })
      .where(eq(runSteps.id, row.id));
    await stepEvent("succeeded");
    return result.output;
  }

  // Dead-letter: record terminal failure on the run, unless another worker already moved it.
  if (!(lastError instanceof StaleRunStateError) && !isTerminal(step)) {
    const message = `step "${step}" failed after ${attemptsMade} attempt(s): ${errorText(lastError)}`;
    try {
      await transition(db, runId, step, "failed", { error: message, totalCostUsd: await ledgerCostForRun(db, runId) });
    } catch (transitionErr) {
      if (!(transitionErr instanceof StaleRunStateError)) throw transitionErr;
    }
  }
  throw lastError;
}

/* ------------------------------------------------------------------ */
/* Resume map (pg-boss workers, src/worker/engine.ts)                 */
/* ------------------------------------------------------------------ */

/**
 * Persisted state → the step function that advances it (implemented in pipeline.ts as REFRESH_STEPS).
 * `null` = nothing to do: a human gate (awaiting_approval) or a terminal state.
 */
export const NEXT_STEP_BY_STATE = {
  queued: "startRun",
  crawling: "crawlStep",
  prioritizing: "prioritizeStep",
  drafting: "draftStep",
  verifying_claims: "verifyClaimsStep",
  evaluating: "evaluateStep",
  awaiting_approval: null,
  publishing: "publishStep",
  published: null,
  rejected: null,
  failed: null,
  no_changes: null,
} as const satisfies Record<RunState, string | null>;

export type RefreshStepName = NonNullable<(typeof NEXT_STEP_BY_STATE)[RunState]>;

export function resumableNextStep(state: RunState): RefreshStepName | null {
  return NEXT_STEP_BY_STATE[state];
}

export const RESUMABLE_RUN_STATES: readonly RunState[] = [
  "queued",
  "crawling",
  "prioritizing",
  "drafting",
  "verifying_claims",
  "evaluating",
  "publishing",
];

/**
 * Runs not in a terminal state and not parked at the human gate — candidates for a resume sweep.
 * `workspaceId` scopes the sweep to one workspace or a set of workspaces (an empty array matches nothing).
 */
export async function findResumableRuns(
  db: DbExecutor,
  workspaceId?: string | readonly string[],
): Promise<Pick<RefreshRunRow, "id" | "state" | "workspaceId">[]> {
  const scope =
    workspaceId === undefined
      ? undefined
      : typeof workspaceId === "string"
        ? eq(refreshRuns.workspaceId, workspaceId)
        : workspaceId.length
          ? inArray(refreshRuns.workspaceId, [...workspaceId])
          : sql`false`;
  return db
    .select({ id: refreshRuns.id, state: refreshRuns.state, workspaceId: refreshRuns.workspaceId })
    .from(refreshRuns)
    .where(and(inArray(refreshRuns.state, [...RESUMABLE_RUN_STATES]), scope))
    .orderBy(refreshRuns.createdAt);
}
