/**
 * Workflow engine integration tests: real Postgres + real pg-boss (isolated `pgboss_test_<random>` schema, dropped
 * afterwards), throwaway fixture workspaces, MockProvider with canned outputs. Runs are driven ONLY by pg-boss jobs.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { pages, runSteps } from "../db/schema.js";
import type { EventEnvelope } from "../events/bus.js";
import { createRefreshRun, getRun, transition } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import type { WorkflowEngine } from "./engine.js";
import { QUEUES } from "./queues.js";
import {
  collectEvents,
  dropTestSchema,
  fakePublisher,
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
const publisher = fakePublisher();
const fixtures: SeededFixture[] = [];
const engines: WorkflowEngine[] = [];
let fxMain: SeededFixture;
let fxCrash: SeededFixture;
let fxSimulated: SeededFixture;

/** A never-settling LLM answer: the step stays "running" until its process goes away. */
const stall = () => new Promise<never>(() => {});
let stallDrafting = true;

function engine(overrides: Partial<Parameters<typeof testEngine>[1]> = {}): WorkflowEngine {
  const e = testEngine(db, {
    schema,
    llm: llm.provider,
    workspaceIds: fixtures.map((f) => f.workspaceId),
    publishRun: publisher.publishRun,
    publishPreconditions: publisher.publishPreconditions,
    ...overrides,
  });
  engines.push(e);
  return e;
}

async function advanceJobs(e: WorkflowEngine, runId: string) {
  return e.pgBoss!.findJobs<{ runId: string }>(QUEUES.advance, { key: runId });
}

beforeAll(async () => {
  fxMain = llm.add(await seedFixture(db));
  fxCrash = llm.add(await seedFixture(db), (call) => (call.purpose === "draft_hunks" && stallDrafting ? stall() : undefined));
  fxSimulated = llm.add(await seedFixture(db));
  fixtures.push(fxMain, fxCrash, fxSimulated);
});

afterAll(async () => {
  for (const e of engines) await e.stop({ graceful: false }).catch(() => undefined);
  for (const f of fixtures) await cleanupFixture(db, f.workspaceId);
  await dropTestSchema(db, schema);
  await closeDb();
});

describe("WorkflowEngine: one pg-boss job per step", () => {
  let e1: WorkflowEngine;
  let runId: string;
  let events: EventEnvelope[];
  let closeEvents: () => Promise<void>;

  beforeAll(async () => {
    ({ events, close: closeEvents } = await collectEvents(fxMain.workspaceId));
    e1 = engine();
    await e1.start();
  });

  afterAll(async () => {
    await closeEvents();
  });

  it(
    "drives queued → … → awaiting_approval purely through refresh-advance jobs and parks without a job",
    async () => {
      const created = await e1.createManualRun({ workspaceId: fxMain.workspaceId, pageId: fxMain.targetPageId });
      runId = created.runId;
      expect(created.jobId).toMatch(/^[0-9a-f-]{36}$/);

      const run = await waitForRunState(db, runId, ["awaiting_approval", "failed"]);
      expect(run.error).toBeNull();
      expect(run.state).toBe("awaiting_approval");
      expect(run.trigger).toBe("manual");
      expect(run.priorityBreakdown?.excluded).toBe(false); // computed by the prioritizer for this page
      expect(run.revisionHash).toMatch(/^[0-9a-f]{64}$/);

      const steps = await stepRows(db, runId);
      expect(steps.map((s) => [s.step, s.status, s.attempt])).toEqual([
        ["crawling", "succeeded", 1],
        ["prioritizing", "succeeded", 1],
        ["drafting", "succeeded", 1],
        ["verifying_claims", "succeeded", 1],
        ["evaluating", "succeeded", 1],
      ]);

      // One job per step (queued→crawling has no run_steps row), all completed; nothing queued or active for
      // the parked run — awaiting_approval holds no job and no timer.
      const jobs = await waitFor(
        async () => {
          const j = await advanceJobs(e1, runId);
          return j.length === 6 && j.every((x) => x.state === "completed") ? j : null;
        },
        { what: "6 completed advance jobs" },
      );
      expect(jobs.every((j) => j.singletonKey === runId && j.data.runId === runId)).toBe(true);
      const status = await e1.status(fxMain.workspaceId);
      expect(status.queues[QUEUES.advance]).toMatchObject({ queued: 0, active: 0, failed: 0, completed: 6 });
      expect(status.workersRunning).toBe(true);
      expect(status.schedules.map((s) => s.queue)).toContain(QUEUES.resume);
    },
    40_000,
  );

  it(
    "emits run.created, one run.state event per transition and run.step events (delivered on commit)",
    async () => {
      const forRun = await waitFor(
        async () => {
          const evs = events.filter((ev) => "runId" in ev && ev.runId === runId);
          return evs.some((ev) => ev.type === "run.state" && ev.to === "awaiting_approval") ? evs : null;
        },
        { what: "run.state awaiting_approval event" },
      );
      expect(forRun[0]).toMatchObject({ type: "run.created", workspaceId: fxMain.workspaceId, pageId: fxMain.targetPageId, trigger: "manual" });
      const transitions = forRun.flatMap((ev) => (ev.type === "run.state" ? [`${ev.from}→${ev.to}`] : []));
      expect(transitions).toEqual([
        "queued→crawling",
        "crawling→prioritizing",
        "prioritizing→drafting",
        "drafting→verifying_claims",
        "verifying_claims→evaluating",
        "evaluating→awaiting_approval",
      ]);
      const stepEvents = forRun.flatMap((ev) => (ev.type === "run.step" ? [`${ev.step}:${ev.status}`] : []));
      expect(stepEvents).toContain("drafting:running");
      expect(stepEvents).toContain("drafting:succeeded");
      expect(stepEvents.filter((s) => s.endsWith(":succeeded"))).toHaveLength(5);
    },
    20_000,
  );

  it(
    "the parked run survives an engine restart (no job re-created), then requestPublish resumes it to published exactly once",
    async () => {
      await e1.stop();
      const e2 = engine();
      await e2.start(); // start() runs the resume sweep
      expect((await e2.resumeSweep()).enqueued).not.toContain(runId);
      await new Promise((r) => setTimeout(r, 1200)); // > 2 poll intervals
      expect((await getRun(db, runId)).state).toBe("awaiting_approval");
      expect((await advanceJobs(e2, runId)).filter((j) => j.state !== "completed")).toHaveLength(0);

      // Two concurrent publish requests: one transition, one publication.
      const [a, b] = await Promise.all([e2.requestPublish(runId), e2.requestPublish(runId)]);
      const first = [a, b].find((r) => !r.alreadyPublished)!;
      const second = [a, b].find((r) => r !== first)!;
      expect(first).toMatchObject({ runId, state: "publishing", alreadyPublished: false });
      expect(first.jobId).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.idempotencyKey).toBe(`${runId}:${(await getRun(db, runId)).revisionHash}:github_pr`);
      expect(second.alreadyPublished).toBe(true);
      expect(["publishing", "published"]).toContain(second.state);

      const published = await waitForRunState(db, runId, ["published", "failed"]);
      expect(published.state).toBe("published");
      expect(published.publishAdapter).toBe("github_pr");
      expect(published.completedAt).toBeInstanceOf(Date);
      expect(publisher.calls.filter((c) => c.runId === runId)).toEqual([{ runId, adapterType: "github_pr" }]);
      expect((await stepRows(db, runId, "publishing")).map((s) => s.status)).toEqual(["succeeded"]);

      const again = await e2.requestPublish(runId);
      expect(again).toMatchObject({ runId, state: "published", alreadyPublished: true, jobId: null });
      await new Promise((r) => setTimeout(r, 800));
      expect(publisher.calls.filter((c) => c.runId === runId)).toHaveLength(1);
      const toPublishing = events.filter((ev) => ev.type === "run.state" && ev.runId === runId && ev.to === "publishing");
      expect(toPublishing).toHaveLength(1);
      await e2.stop();
    },
    40_000,
  );

  it("refuses to publish a run that is not at the approval gate", async () => {
    const e = engine({ runWorkers: false });
    await e.start();
    const id = await createRefreshRun(db, { workspaceId: fxMain.workspaceId, pageId: fxMain.contentDecayPageId, trigger: "manual" });
    await expect(e.requestPublish(id)).rejects.toMatchObject({ status: 409 });
    await expect(e.requestPublish(crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
    await transition(db, id, "queued", "failed", { error: "test cleanup" });
    await e.stop();
  });
});

describe("WorkflowEngine: crash-safe resume", () => {
  it(
    "an engine stopped mid-step (LLM call in flight) is replaced by a new instance that finishes the run",
    async () => {
      const e3 = engine();
      await e3.start();
      const { runId } = await e3.createManualRun({ workspaceId: fxCrash.workspaceId, pageId: fxCrash.targetPageId });
      // Drafting starts and its LLM call never returns: the process "hangs" mid-step.
      await waitFor(
        async () => (await stepRows(db, runId, "drafting")).find((s) => s.status === "running"),
        { what: "a running drafting attempt" },
      );
      await e3.stop({ graceful: false }); // pg-boss fails the in-flight job; no handler of ours runs any more
      expect((await getRun(db, runId)).state).toBe("drafting");

      stallDrafting = false;
      const e4 = engine();
      await e4.start(); // resume sweep → new advance job for the orphaned run
      const run = await waitForRunState(db, runId, ["awaiting_approval", "failed"]);
      expect(run.error).toBeNull();
      expect(run.state).toBe("awaiting_approval");
      const drafting = await stepRows(db, runId, "drafting");
      expect(drafting.map((s) => [s.attempt, s.status])).toEqual([
        [1, "failed"],
        [2, "succeeded"],
      ]);
      expect(drafting[0]!.error).toContain("abandoned");
      await e4.stop();
    },
    40_000,
  );

  it(
    "a run left in drafting with a stale running attempt and no job is completed by start()'s resume sweep",
    async () => {
      const fx = fxSimulated;
      const runId = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.targetPageId, trigger: "manual" });
      const [page] = await db.select().from(pages).where(eq(pages.id, fx.targetPageId));
      await transition(db, runId, "queued", "crawling");
      await transition(db, runId, "crawling", "prioritizing", { baseContentHash: page!.contentHash });
      await transition(db, runId, "prioritizing", "drafting", { brandProfileId: fx.profileId });
      // The "crashed" process's attempt row, still marked running; no pg-boss job exists for the run.
      await db.insert(runSteps).values({ refreshRunId: runId, step: "drafting", status: "running", attempt: 1 });

      const e5 = engine();
      await e5.start();
      const status = await e5.status(fx.workspaceId);
      expect(status.started).toBe(true);
      const run = await waitForRunState(db, runId, ["awaiting_approval", "failed"]);
      expect(run.state).toBe("awaiting_approval");
      const drafting = await stepRows(db, runId, "drafting");
      expect(drafting.map((s) => [s.attempt, s.status])).toEqual([
        [1, "failed"],
        [2, "succeeded"],
      ]);
      expect(drafting[0]!.error).toContain("abandoned");
      expect(llm.callsFor(fx.workspaceId, "draft_hunks")).toHaveLength(1);
      await e5.stop();
    },
    40_000,
  );
});
