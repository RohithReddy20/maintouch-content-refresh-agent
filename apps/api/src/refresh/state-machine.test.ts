import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUN_STATES } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import { refreshRuns, runSteps } from "../db/schema.js";
import {
  createRefreshRun,
  getRun,
  GuardViolationError,
  IllegalTransitionError,
  NonRetryableError,
  resumableNextStep,
  RunLockError,
  runStep,
  StaleRunStateError,
  transition,
} from "./state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "./test-fixtures.js";

const db = getDb();
let fx: SeededFixture;

beforeAll(async () => {
  fx = await seedFixture(db);
});

afterAll(async () => {
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

/** Creates a run on `pageId` and moves it straight to `state` via legal transitions. */
async function runIn(pageId: string, state: "queued" | "crawling" | "prioritizing" | "drafting"): Promise<string> {
  const id = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId, trigger: "manual" });
  const path = ["queued", "crawling", "prioritizing", "drafting"] as const;
  for (let i = 1; i <= path.indexOf(state); i++) await transition(db, id, path[i - 1]!, path[i]!);
  return id;
}

async function failRun(id: string) {
  const run = await getRun(db, id);
  if (run.state !== "failed") await transition(db, id, run.state, "failed", { error: "test cleanup" });
}

async function stepRows(runId: string, step: (typeof RUN_STATES)[number]) {
  return db
    .select()
    .from(runSteps)
    .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, step)))
    .orderBy(asc(runSteps.attempt));
}

describe("createRefreshRun + run lock", () => {
  it("creates a queued run and refuses a second non-terminal run for the same page", async () => {
    const id = await createRefreshRun(db, {
      workspaceId: fx.workspaceId,
      pageId: fx.contentDecayPageId,
      trigger: "m1_eval",
      priorityScore: 0.5,
      priorityBreakdown: fx.priority,
    });
    const run = await getRun(db, id);
    expect(run.state).toBe("queued");
    expect(run.priorityBreakdown?.strikingQueries[0]?.query).toBe(fx.priority.strikingQueries[0]?.query);
    expect(run.startedAt).toBeNull();

    await expect(
      createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "manual" }),
    ).rejects.toBeInstanceOf(RunLockError);

    await transition(db, id, "queued", "failed", { error: "released" });
    const again = await createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "manual" });
    expect(again).not.toBe(id);
    await failRun(again);
  });

  it("serializes concurrent creators: exactly one wins the page lock", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        createRefreshRun(db, { workspaceId: fx.workspaceId, pageId: fx.contentDecayPageId, trigger: "schedule" }),
      ),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const locked = results.filter((r) => r.status === "rejected" && r.reason instanceof RunLockError);
    expect(ok).toHaveLength(1);
    expect(locked).toHaveLength(3);
    await failRun((ok[0] as PromiseFulfilledResult<string>).value);
  });

  it("rejects a page from another workspace", async () => {
    await expect(
      createRefreshRun(db, { workspaceId: crypto.randomUUID(), pageId: fx.contentDecayPageId, trigger: "manual" }),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });
});

describe("transition", () => {
  it("rejects transitions not in RUN_TRANSITIONS without touching the row", async () => {
    const id = await runIn(fx.contentDecayPageId, "queued");
    await expect(transition(db, id, "queued", "drafting")).rejects.toBeInstanceOf(IllegalTransitionError);
    await expect(transition(db, id, "queued", "awaiting_approval")).rejects.toBeInstanceOf(IllegalTransitionError);
    expect((await getRun(db, id)).state).toBe("queued");
    await failRun(id);
    await expect(transition(db, id, "failed", "queued")).rejects.toBeInstanceOf(IllegalTransitionError);
  });

  it("uses optimistic concurrency: a second writer from the same state loses", async () => {
    const id = await runIn(fx.contentDecayPageId, "queued");
    const [a, b] = await Promise.allSettled([
      transition(db, id, "queued", "crawling"),
      transition(db, id, "queued", "crawling"),
    ]);
    const outcomes = [a, b].map((r) => r!.status).sort();
    expect(outcomes).toEqual(["fulfilled", "rejected"]);
    const rejected = [a, b].find((r) => r!.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(StaleRunStateError);
    expect((rejected.reason as StaleRunStateError).actual).toBe("crawling");

    // Stale `from` is refused even when the transition itself is legal.
    await expect(transition(db, id, "queued", "failed")).rejects.toBeInstanceOf(StaleRunStateError);
    await failRun(id);
  });

  it("sets startedAt when leaving queued, completedAt on terminal states, and applies the patch", async () => {
    const id = await runIn(fx.contentDecayPageId, "queued");
    const crawling = await transition(db, id, "queued", "crawling", { baseContentHash: "abc" });
    expect(crawling.startedAt).toBeInstanceOf(Date);
    expect(crawling.completedAt).toBeNull();
    expect(crawling.baseContentHash).toBe("abc");
    const failed = await transition(db, id, "crawling", "failed", { error: "boom" });
    expect(failed.completedAt).toBeInstanceOf(Date);
    expect(failed.startedAt?.getTime()).toBe(crawling.startedAt?.getTime());
    expect(failed.error).toBe("boom");
  });

  it("throws StaleRunStateError for a missing run", async () => {
    await expect(transition(db, crypto.randomUUID(), "queued", "crawling")).rejects.toBeInstanceOf(StaleRunStateError);
  });
});

describe("runStep", () => {
  it("retries with exponential backoff and records one run_steps row per attempt", async () => {
    const id = await runIn(fx.contentDecayPageId, "crawling");
    let calls = 0;
    const startedAt: number[] = [];
    const output = await runStep(
      db,
      id,
      "crawling",
      async ({ attempt, runStepId }) => {
        calls += 1;
        startedAt.push(Date.now());
        expect(runStepId).toMatch(/^[0-9a-f-]{36}$/);
        if (attempt < 3) throw new Error(`transient ${attempt}`);
        return { output: { ok: true, attempt }, costUsd: 0.25 };
      },
      { maxAttempts: 3, baseDelayMs: 40, input: { probe: 1 } },
    );
    expect(output).toEqual({ ok: true, attempt: 3 });
    expect(calls).toBe(3);
    // Backoff: ≥ 40ms before attempt 2, ≥ 80ms before attempt 3.
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(35);
    expect(startedAt[2]! - startedAt[1]!).toBeGreaterThanOrEqual(75);

    const rows = await stepRows(id, "crawling");
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([
      [1, "failed"],
      [2, "failed"],
      [3, "succeeded"],
    ]);
    expect(rows[0]!.error).toContain("transient 1");
    expect(rows[2]!.output).toEqual({ ok: true, attempt: 3 });
    expect(rows[2]!.costUsd).toBeCloseTo(0.25);
    expect(rows.every((r) => r.finishedAt !== null && r.durationMs !== null)).toBe(true);
    expect(rows[0]!.input).toEqual({ probe: 1 });
    // runStep does not transition on success — the step fn owns its forward transition.
    expect((await getRun(db, id)).state).toBe("crawling");
    await failRun(id);
  });

  it("dead-letters after the final attempt: run → failed with error text, failed rows kept, error rethrown", async () => {
    const id = await runIn(fx.contentDecayPageId, "drafting");
    await expect(
      runStep(db, id, "drafting", async () => {
        throw new Error("provider outage");
      }, { maxAttempts: 2, baseDelayMs: 1 }),
    ).rejects.toThrow("provider outage");
    const run = await getRun(db, id);
    expect(run.state).toBe("failed");
    expect(run.completedAt).toBeInstanceOf(Date);
    expect(run.error).toContain('step "drafting" failed after 2 attempt(s)');
    expect(run.error).toContain("provider outage");
    const rows = await stepRows(id, "drafting");
    expect(rows.map((r) => r.status)).toEqual(["failed", "failed"]);
  });

  it("does not retry NonRetryableError (guards) and fails the run immediately", async () => {
    const id = await runIn(fx.contentDecayPageId, "prioritizing");
    let calls = 0;
    await expect(
      runStep(db, id, "prioritizing", async () => {
        calls += 1;
        throw new GuardViolationError(["page is locked"]);
      }, { maxAttempts: 5, baseDelayMs: 1 }),
    ).rejects.toBeInstanceOf(GuardViolationError);
    expect(calls).toBe(1);
    const run = await getRun(db, id);
    expect(run.state).toBe("failed");
    expect(run.error).toContain("page is locked");
  });

  it("refuses to run a step the run is not in, leaving the run untouched", async () => {
    const id = await runIn(fx.contentDecayPageId, "queued");
    await expect(runStep(db, id, "drafting", async () => ({ output: 1 }))).rejects.toBeInstanceOf(StaleRunStateError);
    expect((await getRun(db, id)).state).toBe("queued");
    expect(await stepRows(id, "drafting")).toHaveLength(0);
    await failRun(id);
  });

  it("marks a crashed attempt (dangling running row) as abandoned and continues numbering", async () => {
    const id = await runIn(fx.contentDecayPageId, "crawling");
    await db.insert(runSteps).values({ refreshRunId: id, step: "crawling", status: "running", attempt: 1 });
    const out = await runStep(db, id, "crawling", async ({ attempt }) => {
      await transition(db, id, "crawling", "prioritizing");
      return { output: attempt };
    });
    expect(out).toBe(2);
    const rows = await stepRows(id, "crawling");
    expect(rows.map((r) => [r.attempt, r.status])).toEqual([
      [1, "failed"],
      [2, "succeeded"],
    ]);
    expect(rows[0]!.error).toContain("abandoned");
    expect((await getRun(db, id)).state).toBe("prioritizing");
    await failRun(id);
  });

  it("does not mark the run failed when another worker already moved it (lost race)", async () => {
    const id = await runIn(fx.contentDecayPageId, "crawling");
    await expect(
      runStep(db, id, "crawling", async () => {
        // Simulate a concurrent worker advancing the run mid-step.
        await db.update(refreshRuns).set({ state: "prioritizing" }).where(eq(refreshRuns.id, id));
        await transition(db, id, "crawling", "prioritizing");
        return { output: null };
      }, { maxAttempts: 3, baseDelayMs: 1 }),
    ).rejects.toBeInstanceOf(StaleRunStateError);
    expect((await getRun(db, id)).state).toBe("prioritizing");
    expect(await stepRows(id, "crawling")).toHaveLength(1);
    await failRun(id);
  });
});

describe("resumableNextStep", () => {
  it("maps every persisted state to the step that advances it (null = human gate / terminal)", () => {
    expect(Object.fromEntries(RUN_STATES.map((s) => [s, resumableNextStep(s)]))).toEqual({
      queued: "startRun",
      crawling: "crawlStep",
      prioritizing: "prioritizeStep",
      drafting: "draftStep",
      verifying_claims: "verifyClaimsStep",
      evaluating: "evaluateStep",
      awaiting_approval: null,
      publishing: "publishStep",
      published: null,
      no_changes: null,
      rejected: null,
      failed: null,
    });
  });
});
