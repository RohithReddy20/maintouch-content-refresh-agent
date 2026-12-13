/**
 * Week-after-week guardrails through the engine (spec §2.3): page cooldown (+ explicit manual override), locked
 * pages, and the weekly scheduler (skips with reasons, one run per page under concurrent ticks, schedule sync).
 * Real Postgres + real pg-boss in isolated schemas; throwaway fixture workspaces; MockProvider.
 */
import { and, eq, notInArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TERMINAL_RUN_STATES } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import { pages, refreshRuns, workspaces } from "../db/schema.js";
import { NonRetryableError } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import type { WorkflowEngine } from "./engine.js";
import { QUEUES } from "./queues.js";
import { dropTestSchema, FixtureLlm, stepRows, testEngine, testSchemaName, waitFor, waitForRunState } from "./test-helpers.js";

const db = getDb();
const DAY = 86_400_000;
const workerSchema = testSchemaName();
const apiSchema = testSchemaName();
const llm = new FixtureLlm();
const fixtures: SeededFixture[] = [];
let fxCooldown: SeededFixture;
let fxLocked: SeededFixture;
let fxSchedJob: SeededFixture;
let fxWeekly: SeededFixture;
let worker: WorkflowEngine;
let api: WorkflowEngine;

async function pageIdByUrl(url: string): Promise<string> {
  const [p] = await db.select({ id: pages.id }).from(pages).where(eq(pages.url, url));
  return p!.id;
}

async function activeRunsFor(pageId: string) {
  return db
    .select({ id: refreshRuns.id })
    .from(refreshRuns)
    .where(and(eq(refreshRuns.pageId, pageId), notInArray(refreshRuns.state, [...TERMINAL_RUN_STATES])));
}

beforeAll(async () => {
  fxCooldown = llm.add(await seedFixture(db));
  fxLocked = llm.add(await seedFixture(db));
  fxSchedJob = llm.add(await seedFixture(db));
  fxWeekly = llm.add(await seedFixture(db));
  fixtures.push(fxCooldown, fxLocked, fxSchedJob, fxWeekly);

  await db.update(pages).set({ lastPublishedAt: new Date(Date.now() - 3 * DAY) }).where(eq(pages.id, fxCooldown.targetPageId));
  await db
    .update(pages)
    .set({ locked: true, lockReason: "legal review pending" })
    .where(eq(pages.id, await pageIdByUrl(fxLocked.site.urls.seoFundamentals)));
  // Weekly fixture: one page in cooldown, one locked.
  await db.update(pages).set({ lastPublishedAt: new Date(Date.now() - 3 * DAY) }).where(eq(pages.id, fxWeekly.contentDecayPageId));
  await db
    .update(pages)
    .set({ locked: true, lockReason: "legal review pending" })
    .where(eq(pages.id, await pageIdByUrl(fxWeekly.site.urls.seoFundamentals)));

  worker = testEngine(db, {
    schema: workerSchema,
    llm: llm.provider,
    workspaceIds: [fxCooldown.workspaceId, fxLocked.workspaceId, fxSchedJob.workspaceId],
  });
  await worker.start();
  // API-only engine (no workers): enqueues and schedules, but nothing it queues is executed.
  api = testEngine(db, { schema: apiSchema, llm: llm.provider, workspaceIds: [fxWeekly.workspaceId], runWorkers: false });
  await api.start();
});

afterAll(async () => {
  for (const e of [worker, api]) await e?.stop({ graceful: false }).catch(() => undefined);
  for (const f of fixtures) await cleanupFixture(db, f.workspaceId);
  await dropTestSchema(db, workerSchema);
  await dropTestSchema(db, apiSchema);
  await closeDb();
});

describe("cooldown and lock guards (manual trigger)", () => {
  it(
    "a page published 3 days ago fails at prioritizing with a cooldown violation, before any LLM call",
    async () => {
      const { runId } = await worker.createManualRun({ workspaceId: fxCooldown.workspaceId, pageId: fxCooldown.targetPageId });
      const run = await waitForRunState(db, runId, ["failed", "awaiting_approval"]);
      expect(run.state).toBe("failed");
      expect(run.error).toContain('step "prioritizing" failed after 1 attempt(s)');
      expect(run.error).toMatch(/cooldown: last published 3\.0 days ago \(< 28-day cooldown\)/);
      expect(run.cooldownOverride).toBe(false);
      expect(run.priorityBreakdown?.exclusionReasons.some((r) => r.startsWith("cooldown_until:"))).toBe(true);
      expect(llm.callsFor(fxCooldown.workspaceId)).toHaveLength(0);
    },
    30_000,
  );

  it(
    "overrideCooldown: true passes ONLY the cooldown guard and records cooldownOverridden in the step output",
    async () => {
      const { runId } = await worker.createManualRun({
        workspaceId: fxCooldown.workspaceId,
        pageId: fxCooldown.targetPageId,
        overrideCooldown: true,
      });
      const run = await waitForRunState(db, runId, ["failed", "awaiting_approval"]);
      expect(run.error).toBeNull();
      expect(run.state).toBe("awaiting_approval");
      expect(run.cooldownOverride).toBe(true);
      expect(run.priorityBreakdown).toMatchObject({ excluded: false, exclusionReasons: [] });
      const [prioritizing] = await stepRows(db, runId, "prioritizing");
      expect(prioritizing!.output).toMatchObject({
        cooldownOverridden: true,
        guards: { cooldownActive: true, cooldownOverride: true, pageLocked: false },
      });
    },
    30_000,
  );

  it("refuses a cooldown override on a scheduled run (no run is created)", async () => {
    await expect(
      worker.createManualRun({ workspaceId: fxLocked.workspaceId, pageId: fxLocked.targetPageId, overrideCooldown: true, trigger: "schedule" }),
    ).rejects.toBeInstanceOf(NonRetryableError);
    expect(await activeRunsFor(fxLocked.targetPageId)).toHaveLength(0);
  });

  it(
    "a locked page fails at prioritizing with a guard violation (an override cannot unlock it)",
    async () => {
      const pageId = await pageIdByUrl(fxLocked.site.urls.seoFundamentals);
      const { runId } = await worker.createManualRun({ workspaceId: fxLocked.workspaceId, pageId, overrideCooldown: true });
      const run = await waitForRunState(db, runId, ["failed", "awaiting_approval"]);
      expect(run.state).toBe("failed");
      expect(run.error).toContain("GuardViolationError");
      expect(run.error).toContain("page is locked (legal review pending)");
      expect(run.error).toContain("prioritizer excluded this page: locked_page:legal review pending");
      expect(llm.callsFor(fxLocked.workspaceId)).toHaveLength(0);
    },
    30_000,
  );
});

describe("weekly scheduler", () => {
  it("rolls back run creation if its durable job cannot be enqueued", async () => {
    const input = { workspaceId: fxWeekly.workspaceId, pageId: fxWeekly.targetPageId };
    const before = await db.select({ id: refreshRuns.id }).from(refreshRuns).where(eq(refreshRuns.workspaceId, input.workspaceId));
    const brokenQueue = vi.spyOn(api, "enqueueAdvance").mockRejectedValueOnce(new Error("Queue unavailable"));
    try {
      await expect(api.createManualRun(input)).rejects.toThrow("Queue unavailable");
      expect(await db.select({ id: refreshRuns.id }).from(refreshRuns).where(eq(refreshRuns.workspaceId, input.workspaceId))).toEqual(before);
    } finally {
      brokenQueue.mockRestore();
    }
  });
  it("syncSchedules schedules opted-in workspaces (key = workspaceId) and unschedules disabled ones", async () => {
    const ws = fxWeekly.workspaceId;
    await db.update(workspaces).set({ scheduleEnabled: true, scheduleCron: "15 7 * * 2" }).where(eq(workspaces.id, ws));
    const first = await api.syncSchedules();
    expect(first.scheduled).toEqual([{ queue: QUEUES.weekly, key: ws, cron: "15 7 * * 2" }]);
    expect(first.errors).toEqual([]);
    expect((await api.syncSchedules()).scheduled).toEqual([]); // idempotent
    const status = await api.status(ws);
    expect(status.schedules).toEqual([expect.objectContaining({ queue: QUEUES.weekly, key: ws, cron: "15 7 * * 2", timezone: "UTC", workspaceId: ws })]);
    expect(status.workersRunning).toBe(false);

    await db.update(workspaces).set({ scheduleEnabled: false }).where(eq(workspaces.id, ws));
    expect((await api.syncSchedules()).unscheduled).toEqual([{ queue: QUEUES.weekly, key: ws }]);
    expect((await api.status(ws)).schedules).toEqual([]);
  });

  it("weekly ticks skip cooldown / locked pages with reasons and never start two runs for one page", async () => {
    const ws = fxWeekly.workspaceId;
    const seoFundamentals = await pageIdByUrl(fxWeekly.site.urls.seoFundamentals);
    await db.update(workspaces).set({ scheduleMaxRuns: 3 }).where(eq(workspaces.id, ws));

    // Two overlapping ticks (e.g. a slow tick and a manual "run now").
    const [a, b] = await Promise.all([api.runWeeklyTick(ws), api.runWeeklyTick(ws)]);
    const started = [...a.started, ...b.started];
    expect(started.length).toBeGreaterThanOrEqual(1);
    expect(new Set(started.map((s) => s.pageId)).size).toBe(started.length);
    for (const s of started) {
      expect(await activeRunsFor(s.pageId)).toHaveLength(1);
      const other = a.started.includes(s) ? b : a;
      const reasons = other.skipped.find((x) => x.pageId === s.pageId)?.reasons ?? [];
      expect(reasons.some((r) => /^(run_lock:|active_run:)/.test(r))).toBe(true);
    }
    for (const tick of [a, b]) {
      expect(tick.candidates).toBe(4); // the fixture's blog pages
      const reasonsOf = (pageId: string) => tick.skipped.find((x) => x.pageId === pageId)?.reasons ?? [];
      expect(reasonsOf(fxWeekly.contentDecayPageId).some((r) => r.startsWith("cooldown_until:"))).toBe(true);
      expect(reasonsOf(seoFundamentals)).toContain("locked_page:legal review pending");
      expect(tick.started.map((s) => s.pageId)).not.toContain(fxWeekly.contentDecayPageId);
      expect(tick.started.map((s) => s.pageId)).not.toContain(seoFundamentals);
    }
    const runs = await db.select().from(refreshRuns).where(eq(refreshRuns.workspaceId, ws));
    expect(runs.every((r) => r.trigger === "schedule" && r.state === "queued")).toBe(true);
    expect(runs).toHaveLength(started.length);

    // A later tick never starts a second run for a page that already has one (the in-flight run holds it).
    const c = await api.runWeeklyTick(ws);
    const startedIds = new Set(started.map((s) => s.pageId));
    expect(c.started.filter((s) => startedIds.has(s.pageId))).toEqual([]);
    for (const s of started) {
      expect(c.skipped.find((x) => x.pageId === s.pageId)?.reasons.some((r) => r.startsWith("active_run:queued:"))).toBe(true);
    }
    // Pages held back last time by the same-batch cluster dedupe stay held while their cluster-mate's run is in flight.
    const clusterHeld = a.skipped.filter((x) => x.reasons.some((r) => r.startsWith("cannibalization_cluster_with:")));
    for (const h of clusterHeld) {
      expect(c.started.map((s) => s.pageId)).not.toContain(h.pageId);
      expect(c.skipped.find((x) => x.pageId === h.pageId)?.reasons.some((r) => r.startsWith("cannibalization_cluster_in_flight:"))).toBe(true);
    }
    // Each started run got exactly one queued advance job (no workers in this engine).
    expect((await api.status(ws)).queues[QUEUES.advance]).toMatchObject({ queued: started.length + c.started.length, active: 0 });
  });

  it(
    "the workspace-weekly job starts scheduled runs that the workers execute, and is a no-op when the schedule is disabled",
    async () => {
      const ws = fxSchedJob.workspaceId;
      await db.update(workspaces).set({ scheduleEnabled: true, scheduleMaxRuns: 1 }).where(eq(workspaces.id, ws));
      await worker.pgBoss!.send(QUEUES.weekly, { workspaceId: ws }, { singletonKey: ws });
      const [run] = await waitFor(
        async () => {
          const rows = await db.select().from(refreshRuns).where(eq(refreshRuns.workspaceId, ws));
          return rows.length ? rows : null;
        },
        { what: "a scheduled run" },
      );
      expect(run!.trigger).toBe("schedule");
      expect(run!.pageId).toBe(fxSchedJob.targetPageId); // top-ranked candidate (GSC decay + AEO gap)
      const done = await waitForRunState(db, run!.id, ["awaiting_approval", "failed"]);
      expect(done.state).toBe("awaiting_approval");

      await db.update(workspaces).set({ scheduleEnabled: false }).where(eq(workspaces.id, ws));
      const jobId = await worker.pgBoss!.send(QUEUES.weekly, { workspaceId: ws }, { singletonKey: ws });
      const job = await waitFor(
        async () => {
          const [j] = await worker.pgBoss!.findJobs(QUEUES.weekly, { id: jobId! });
          return j?.state === "completed" ? j : null;
        },
        { what: "disabled weekly job to complete" },
      );
      expect(job.output).toEqual({ skipped: "schedule disabled for this workspace" });
      expect(await db.select().from(refreshRuns).where(eq(refreshRuns.workspaceId, ws))).toHaveLength(1);
    },
    40_000,
  );
});
