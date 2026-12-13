/**
 * Retry layers of the workflow engine (real Postgres + real pg-boss in an isolated schema):
 * 1. runStep retries a failing step in-process with exponential backoff;
 * 2. infrastructure errors that escape a step are retried by pg-boss (retryLimit / retryBackoff) and, when they
 *    never clear, the job is dead-lettered to `refresh-dead` and the run is failed;
 * 3. a NonRetryableError fails the run immediately and the job completes without a pg-boss retry.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import type { EventEnvelope } from "../events/bus.js";
import { REFRESH_STEPS, type RefreshStepFn } from "../refresh/pipeline.js";
import { getRun } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import type { WorkflowEngine } from "./engine.js";
import { QUEUES } from "./queues.js";
import {
  collectEvents,
  dropTestSchema,
  FixtureLlm,
  stepRows,
  testEngine,
  testSchemaName,
  waitFor,
  waitForRunState,
} from "./test-helpers.js";

const db = getDb();
const schema = testSchemaName();
const llm = new FixtureLlm();
const fixtures: SeededFixture[] = [];
let fxTransient: SeededFixture;
let fxInfra: SeededFixture;
let fxDead: SeededFixture;
let fxGuard: SeededFixture;
let engine: WorkflowEngine;
const events: EventEnvelope[] = [];
const closers: (() => Promise<void>)[] = [];

let transientDraftFailures = 0;
const infraAttemptsAt: number[] = [];

/** Fault injection at the step boundary: errors thrown here escape runStep's bookkeeping, like a dropped DB link. */
const flakyCrawl: RefreshStepFn = async (d, l, runId, deps) => {
  if ((await getRun(d, runId)).workspaceId === fxInfra.workspaceId) {
    infraAttemptsAt.push(Date.now());
    if (infraAttemptsAt.length === 1) throw new Error("simulated infrastructure outage: Connection terminated unexpectedly");
  }
  return REFRESH_STEPS.crawlStep(d, l, runId, deps);
};
const brokenPrioritize: RefreshStepFn = async (d, l, runId, deps) => {
  if ((await getRun(d, runId)).workspaceId === fxDead.workspaceId) {
    throw new Error("simulated persistent infrastructure failure: could not connect to server");
  }
  return REFRESH_STEPS.prioritizeStep(d, l, runId, deps);
};

async function jobsFor(runId: string) {
  return engine.pgBoss!.findJobs<{ runId: string }>(QUEUES.advance, { key: runId });
}

beforeAll(async () => {
  fxTransient = llm.add(await seedFixture(db), (call) => {
    if (call.purpose === "draft_hunks" && transientDraftFailures < 2) {
      transientDraftFailures += 1;
      throw new Error(`simulated provider 529 overloaded (#${transientDraftFailures})`);
    }
    return undefined;
  });
  fxInfra = llm.add(await seedFixture(db));
  fxDead = llm.add(await seedFixture(db));
  fxGuard = llm.add(await seedFixture(db));
  fixtures.push(fxTransient, fxInfra, fxDead, fxGuard);
  for (const f of fixtures) closers.push((await collectEvents(f.workspaceId, events)).close);
  engine = testEngine(db, {
    schema,
    llm: llm.provider,
    workspaceIds: fixtures.map((f) => f.workspaceId),
    steps: { crawlStep: flakyCrawl, prioritizeStep: brokenPrioritize },
    // pg-boss: 1 retry with real exponential backoff (retryDelay 1 s → first retry after 1–2 s).
    jobRetry: { retryLimit: 1, retryDelay: 1, retryBackoff: true },
    pipelineDeps: { stepOptions: { maxAttempts: 3, baseDelayMs: 25 } },
  });
  await engine.start();
});

afterAll(async () => {
  await engine?.stop({ graceful: false }).catch(() => undefined);
  for (const c of closers) await c();
  for (const f of fixtures) await cleanupFixture(db, f.workspaceId);
  await dropTestSchema(db, schema);
  await closeDb();
});

describe("retries", () => {
  it(
    "runStep retries a transient step failure in-process with exponential backoff (no pg-boss retry needed)",
    async () => {
      const { runId } = await engine.createManualRun({ workspaceId: fxTransient.workspaceId, pageId: fxTransient.targetPageId });
      const run = await waitForRunState(db, runId, ["awaiting_approval", "failed"]);
      expect(run.state).toBe("awaiting_approval");
      const drafting = await stepRows(db, runId, "drafting");
      expect(drafting.map((s) => [s.attempt, s.status])).toEqual([
        [1, "failed"],
        [2, "failed"],
        [3, "succeeded"],
      ]);
      expect(drafting[0]!.error).toContain("529 overloaded (#1)");
      const gap1 = drafting[1]!.startedAt.getTime() - drafting[0]!.startedAt.getTime();
      const gap2 = drafting[2]!.startedAt.getTime() - drafting[1]!.startedAt.getTime();
      expect(gap1).toBeGreaterThanOrEqual(25);
      expect(gap2).toBeGreaterThanOrEqual(50);
      const jobs = await jobsFor(runId);
      expect(jobs.every((j) => j.retryCount === 0)).toBe(true);
    },
    40_000,
  );

  it(
    "an infrastructure error escaping a step is retried by pg-boss with backoff, and the run carries on",
    async () => {
      const { runId } = await engine.createManualRun({ workspaceId: fxInfra.workspaceId, pageId: fxInfra.targetPageId });
      const run = await waitForRunState(db, runId, ["awaiting_approval", "failed"]);
      expect(run.state).toBe("awaiting_approval");
      expect(infraAttemptsAt).toHaveLength(2);
      expect(infraAttemptsAt[1]! - infraAttemptsAt[0]!).toBeGreaterThanOrEqual(900); // pg-boss backoff, not a hot loop
      const crawlJob = (await jobsFor(runId)).find((j) => j.retryCount > 0);
      expect(crawlJob).toMatchObject({ state: "completed", retryCount: 1, retryLimit: 1, retryBackoff: true });
      // The failed attempt never reached runStep, so the run's step history is clean.
      expect((await stepRows(db, runId, "crawling")).map((s) => s.status)).toEqual(["succeeded"]);
      const jobEvents = events.filter((e) => e.type === "job" && e.workspaceId === fxInfra.workspaceId);
      expect(jobEvents).toEqual([
        expect.objectContaining({ queue: QUEUES.advance, status: "failed", error: expect.stringContaining("Connection terminated") }),
      ]);
    },
    40_000,
  );

  it(
    "an infrastructure error that never clears dead-letters the job to refresh-dead and fails the run",
    async () => {
      const { runId } = await engine.createManualRun({ workspaceId: fxDead.workspaceId, pageId: fxDead.targetPageId });
      const run = await waitForRunState(db, runId, ["failed", "awaiting_approval"]);
      expect(run.state).toBe("failed");
      expect(run.error).toContain(`dead-lettered to ${QUEUES.dead} after 2 attempt(s) in state "prioritizing"`);
      expect(run.error).toContain("could not connect to server");

      const status = await waitFor(
        async () => {
          const s = await engine.status(fxDead.workspaceId);
          return s.deadLetters.length > 0 ? s : null;
        },
        { what: "dead-lettered job" },
      );
      expect(status.deadLetters).toHaveLength(1);
      expect(status.deadLetters[0]).toMatchObject({
        sourceQueue: QUEUES.advance,
        runId,
        workspaceId: fxDead.workspaceId,
        retryCount: 1,
      });
      expect(status.deadLetters[0]!.error).toContain("could not connect to server");
      expect(status.queues[QUEUES.advance].failed).toBe(1);
      expect(status.queues[QUEUES.dead].queued).toBe(1);
      expect(await engine.deadLetterSummary(fxDead.workspaceId)).toEqual([
        { queue: QUEUES.advance, count: 1, lastError: expect.stringContaining("could not connect to server") },
      ]);
      // Other workspaces don't see it.
      expect((await engine.status(fxInfra.workspaceId)).deadLetters).toEqual([]);
    },
    40_000,
  );

  it(
    "a NonRetryableError (guard violation) fails the run at once: run_steps recorded, job completed, no pg-boss retry",
    async () => {
      const { runId } = await engine.createManualRun({ workspaceId: fxGuard.workspaceId, pageId: fxGuard.pricingPageId });
      const run = await waitForRunState(db, runId, ["failed", "awaiting_approval"]);
      expect(run.state).toBe("failed");
      expect(run.error).toContain('step "prioritizing" failed after 1 attempt(s)');
      expect(run.error).toContain("page is locked");
      const steps = await stepRows(db, runId);
      expect(steps.map((s) => [s.step, s.status, s.attempt])).toEqual([
        ["crawling", "succeeded", 1],
        ["prioritizing", "failed", 1],
      ]);
      expect(steps[1]!.error).toContain("GuardViolationError");
      const jobs = await waitFor(
        async () => {
          const j = await jobsFor(runId);
          return j.length === 3 && j.every((x) => x.state === "completed") ? j : null;
        },
        { what: "3 completed jobs" },
      );
      expect(jobs.map((j) => j.retryCount)).toEqual([0, 0, 0]);
      expect((await engine.status(fxGuard.workspaceId)).deadLetters).toEqual([]);
      expect(llm.callsFor(fxGuard.workspaceId)).toHaveLength(0);
      await waitFor(async () => events.some((e) => e.type === "job" && e.workspaceId === fxGuard.workspaceId), {
        what: "job failed event",
      });
    },
    40_000,
  );
});

it("worker status never mixes jobs from different points in time during a schedule lookup", async () => {
  const boss = engine.pgBoss!;
  const workspaceId = fxGuard.workspaceId;
  const read = boss.getSchedules.bind(boss);
  // Simulate a late dead letter while the secondary schedule lookup is awaiting another connection.
  const spy = vi.spyOn(boss, "getSchedules").mockImplementationOnce(async () => {
    await boss.send(QUEUES.dead, { workspaceId });
    return read();
  });
  try {
    const status = await engine.status(workspaceId);
    expect(spy).toHaveBeenCalled();
    expect(status.deadLetters).toHaveLength(status.queues[QUEUES.dead].queued);
    const next = await engine.status(workspaceId);
    expect(next.queues[QUEUES.dead].queued).toBe(1);
    expect(next.deadLetters).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});
