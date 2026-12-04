/**
 * TEST-ONLY helpers for the workflow-engine integration tests (real Postgres + real pg-boss). Never imported by
 * production code. Every engine runs in an isolated `pgboss_test_<random>` schema scoped to throwaway fixture
 * workspaces, and the LLM is MockProvider with the canned fixture outputs from src/refresh/test-fixtures.ts.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { RunState } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { runSteps } from "../db/schema.js";
import { EventSubscriber, type EventEnvelope } from "../events/bus.js";
import { MockProvider, type MockCall } from "../llm/mock.js";
import type { PublishRunFn } from "../refresh/pipeline.js";
import { getRun, transition, type RefreshRunRow } from "../refresh/state-machine.js";
import { cannedClaims, cannedDraft, cannedJudge, type SeededFixture } from "../refresh/test-fixtures.js";
import { WorkflowEngine, type EngineOptions, type PublishPreconditionsFn } from "./engine.js";

export function testSchemaName(): string {
  return `pgboss_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export async function dropTestSchema(db: Db, schema: string): Promise<void> {
  if (!/^pgboss_test_[a-z0-9]+$/.test(schema)) throw new Error(`refusing to drop non-test schema ${schema}`);
  await db.execute(sql`drop schema if exists ${sql.identifier(schema)} cascade`);
}

/** Fault hook per workspace: return a value to answer the call, undefined for the canned answer, or throw. */
export type LlmFault = (call: MockCall) => unknown;

/**
 * One MockProvider for many fixture workspaces: answers each structured call with that workspace's canned
 * draft / claims / judge output (call.meta.workspaceId picks the fixture). Faults inject failures or stalls.
 */
export class FixtureLlm {
  readonly fixtures = new Map<string, SeededFixture>();
  readonly faults = new Map<string, LlmFault>();
  readonly provider: MockProvider;

  constructor() {
    this.provider = new MockProvider({ responder: (call) => this.respond(call) });
  }

  add(fx: SeededFixture, fault?: LlmFault): SeededFixture {
    this.fixtures.set(fx.workspaceId, fx);
    if (fault) this.faults.set(fx.workspaceId, fault);
    return fx;
  }

  callsFor(workspaceId: string, purpose?: MockCall["purpose"]): MockCall[] {
    return this.provider.calls.filter((c) => c.meta.workspaceId === workspaceId && (!purpose || c.purpose === purpose));
  }

  private respond(call: MockCall): unknown {
    const ws = call.meta.workspaceId ?? "";
    const fx = this.fixtures.get(ws);
    if (!fx) throw new Error(`FixtureLlm: no fixture registered for workspace ${ws}`);
    const fault = this.faults.get(ws);
    if (fault) {
      const v = fault(call);
      if (v !== undefined) return v;
    }
    if (call.purpose === "draft_hunks") return cannedDraft(fx.site, fx.factId);
    if (call.purpose === "verify_claims") return cannedClaims(fx.site, fx.factId);
    if (call.purpose === "judge") return cannedJudge(3);
    return undefined;
  }
}

/** Engine with fast test settings (0.5 s polling, immediate pg-boss retries, 5 ms step backoff, silent logs). */
export function testEngine(
  db: Db,
  opts: Omit<EngineOptions, "db"> & { schema: string; workspaceIds: string[] },
): WorkflowEngine {
  return new WorkflowEngine({
    db,
    pollingIntervalSeconds: 0.5,
    jobRetry: { retryLimit: 2, retryDelay: 0, retryBackoff: false },
    log: () => {},
    ...opts,
    pipelineDeps: { stepOptions: { baseDelayMs: 5 }, ...opts.pipelineDeps },
  });
}

export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${opts.what ?? "condition"}`);
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 100));
  }
}

/** Polls refresh_runs until the run reaches one of `states`. */
export async function waitForRunState(
  db: Db,
  runId: string,
  states: RunState | RunState[],
  timeoutMs = 25_000,
): Promise<RefreshRunRow> {
  const want = Array.isArray(states) ? states : [states];
  let last: RunState | null = null;
  try {
    return await waitFor(
      async () => {
        const run = await getRun(db, runId);
        last = run.state;
        return want.includes(run.state) ? run : null;
      },
      { timeoutMs, what: `run ${runId} to reach ${want.join("|")}` },
    );
  } catch (err) {
    throw new Error(`${(err as Error).message} (last state: ${last})`);
  }
}

export async function stepRows(db: Db, runId: string, step?: RunState) {
  return db
    .select()
    .from(runSteps)
    .where(step ? and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, step)) : eq(runSteps.refreshRunId, runId))
    .orderBy(asc(runSteps.startedAt), asc(runSteps.attempt));
}

/** Collects events for one workspace over a dedicated LISTEN connection (into `sink` when given). */
export async function collectEvents(
  workspaceId: string,
  sink: EventEnvelope[] = [],
): Promise<{ events: EventEnvelope[]; close: () => Promise<void> }> {
  const sub = new EventSubscriber();
  const events = sink;
  await sub.subscribe(workspaceId, (e) => events.push(e));
  return { events, close: () => sub.close() };
}

/**
 * Publish fakes (the CMS adapters are B's and tested there): preconditions pass for a drafted run that is at the
 * gate (or already publishing), and publishRun performs the REAL `publishing → published` transition.
 */
export function fakePublisher(): {
  calls: { runId: string; adapterType: string }[];
  publishRun: PublishRunFn;
  publishPreconditions: PublishPreconditionsFn;
} {
  const calls: { runId: string; adapterType: string }[] = [];
  return {
    calls,
    publishPreconditions: async (db, runId) => {
      const run = await getRun(db, runId);
      const atGate = run.state === "awaiting_approval" || run.state === "publishing";
      const problems = [
        ...(atGate ? [] : [`run is ${run.state}`]),
        ...(run.revisionHash ? [] : ["no drafted revision"]),
      ];
      return { ok: problems.length === 0, problems, revisionHash: run.revisionHash, approved: 3, pending: 0 };
    },
    publishRun: async (db, runId, { adapterType }) => {
      calls.push({ runId, adapterType });
      await transition(db, runId, "publishing", "published");
      return { publicationId: null, duplicate: false, adapterType };
    },
  };
}
