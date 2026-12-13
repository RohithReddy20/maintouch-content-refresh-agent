import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAeoProbes } from "../aeo/probe.js";
import type { AeoProbeStatus } from "../aeo/jobs.js";
import { closeDb, getDb } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts } from "../db/schema.js";
import type { AnswerEngine } from "../llm/types.js";
import { DbLedgerSink, LlmCallError, zeroUsage } from "../llm/ledger.js";
import { MockAnswerEngine, MockProvider } from "../llm/mock.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { QUEUES } from "../worker/queues.js";
import { dropTestSchema, testEngine, testSchemaName, waitFor } from "../worker/test-helpers.js";
import { json, testApp } from "./test-helpers.js";

const db = getDb();
const schema = testSchemaName();
const questions = [
  ["Which coffee subscriptions ship recently roasted beans?", "vendor_shortlist"],
  ["How does light roast differ from dark roast?", "comparison"],
  ["How should I store freshly roasted coffee?", "how_to"],
  ["Why does my cold brew taste bitter?", "problem_solution"],
  ["Which brewing methods work with a coarse grind?", "category_discovery"],
];
const llm = new MockProvider({
  responses: { AeoPrompts: { prompts: questions.map(([text, intent]) => ({ text, intent, topic: "coffee brewing" })) } },
});
let unavailable = true;
let failedCalls = 0;
const firstEngine = new MockAnswerEngine({ slot: "first", persona: "first engine", answer: "Try a local coffee roaster." });
const secondEngine = new MockAnswerEngine({
  slot: "second", persona: "second engine", ledger: new DbLedgerSink(db), answer: (question) => {
    if (unavailable && question.includes("cold brew")) throw new LlmCallError("The second engine is offline.", {
      kind: "timeout", provider: "mock", engine: "second", model: "second", usage: { ...zeroUsage(), inputTokens: 70, costUsd: 0.015, costIsEstimate: ++failedCalls === 1 },
    });
    return "Acme provides a coffee guide.";
  },
});
const options = { schema, llm, answerEngines: [firstEngine, secondEngine], workspaceIds: [], jobRetry: { retryLimit: 0 } };
const api = testEngine(db, { ...options, runWorkers: false });
const worker = testEngine(db, options);
const app = testApp(db, { engine: api, llm });
let fx: SeededFixture;
let url: string;

const post = (body: unknown, target = app) => target.request(url, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const status = async () => json<AeoProbeStatus>(await app.request(url));
const waitPhase = (want: AeoProbeStatus["status"]) => waitFor(async () => {
  const current = await status();
  if (current.status === "failed" && want !== "failed") throw new Error(current.error ?? "Visibility check failed");
  return current.status === want && current;
}, { what: want });

beforeAll(async () => {
  fx = await seedFixture(db);
  url = `/api/workspaces/${fx.workspaceId}/aeo/probe`;
  await api.start();
}, 30_000);

afterAll(async () => {
  await worker.stop();
  await api.stop();
  await cleanupFixture(db, fx?.workspaceId);
  await dropTestSchema(db, schema);
  await closeDb();
}, 30_000);

describe("manual visibility checks", () => {
  it("estimates actual engine and question counts, validates bounds, and requires an available queue", async () => {
    expect(await status()).toMatchObject({ status: "idle", promptCount: 1, engineCount: 2, runsPerPrompt: 1, total: 2 });
    for (const body of [{ runsPerPrompt: 0 }, { runsPerPrompt: 4 }, { retryBatchId: randomUUID(), runsPerPrompt: 1 }]) {
      await json(await post(body), 400);
    }
    await json(await post({ retryBatchId: randomUUID() }), 404);
    await json(await post({}, testApp(db)), 503);
    await json(await app.request(`/api/workspaces/${randomUUID()}/aeo/probe`), 404);
  });

  it("keeps the billing identifier on a storage retry and stops pending provider calls after a storage failure", async () => {
    const batchId = randomUUID();
    const ids: string[] = [];
    let canStore = false;
    const engine: AnswerEngine = { slot: "storage", persona: "Storage fixture", async ask(_text, meta) {
      ids.push(meta.aeoProbeRunId!);
      return { answer: "Stored answer", engine: "test", engineFamily: "mock", model: "test",
        usage: { ...zeroUsage(), inputTokens: canStore ? 10 : 2 ** 32 } };
    } };
    const opts = { promptIds: [fx.aeoPromptId], resumeBatchId: batchId, runsPerPrompt: 3, concurrency: 1 };
    await expect(runAeoProbes(db, [engine], fx.workspaceId, opts)).rejects.toThrow();
    expect(ids).toHaveLength(1);
    canStore = true;
    expect(await runAeoProbes(db, [engine], fx.workspaceId, opts)).toMatchObject({ ok: 3, errors: 0 });
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it("generates one bounded question set, records failures and resumes only its missing samples after a restart", async () => {
    await db.update(aeoPrompts).set({ active: false }).where(eq(aeoPrompts.workspaceId, fx.workspaceId));
    expect(await status()).toMatchObject({ status: "idle", promptCount: 5, engineCount: 2, total: 10 });
    const requestId = randomUUID();
    const start = await Promise.all([post({ runsPerPrompt: 2, requestId }), post({ runsPerPrompt: 2, requestId })]);
    const [one, two] = await Promise.all(start.map((res) => json<AeoProbeStatus>(res, 202)));
    expect(one!.jobId).toBe(two!.jobId);
    expect(one).toMatchObject({ status: "queued", ok: 0, errors: 0, runsPerPrompt: 2, total: 20, batchId: expect.any(String) });
    const batchId = one!.batchId!;
    expect(await json(await post({ requestId: randomUUID() }), 409)).toMatchObject({ error: { code: "probe_in_progress" } });
    await api.stop();
    expect(await status()).toEqual(one);
    await api.start();
    await worker.start();
    const partial = await waitPhase("partial");
    expect(partial).toMatchObject({ batchId, ok: 18, errors: 2, total: 20, error: expect.stringContaining("second engine is offline") });
    expect(firstEngine.prompts).toHaveLength(10);
    expect(secondEngine.prompts).toHaveLength(10);

    // Active questions may change after a batch started. A retry must still use the original question IDs.
    await db.update(aeoPrompts).set({ active: false }).where(eq(aeoPrompts.workspaceId, fx.workspaceId));
    await db.update(aeoPrompts).set({ active: true }).where(eq(aeoPrompts.id, fx.aeoPromptId));
    expect(await status()).toMatchObject({ promptCount: 5, nextPlan: { promptCount: 1, engineCount: 2, generatePrompts: false } });
    unavailable = false;
    await worker.stop();
    const resumed = await json<AeoProbeStatus>(await post({ retryBatchId: batchId }), 202);
    expect(resumed).toMatchObject({ batchId, status: "queued", ok: 18, errors: 2, total: 20 });
    expect(resumed.jobId).not.toBe(partial.jobId);
    await worker.start();
    expect(await waitPhase("completed")).toMatchObject({ batchId, ok: 20, errors: 0, total: 20, error: null });
    expect(firstEngine.prompts).toHaveLength(10);
    expect(secondEngine.prompts).toHaveLength(12);
    expect(llm.calls.map((call) => call.purpose)).toEqual(["aeo_prompt_generation"]);
    const rows = await db.select().from(aeoProbeRuns).where(and(eq(aeoProbeRuns.workspaceId, fx.workspaceId), eq(aeoProbeRuns.batchId, batchId)));
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((r) => r.promptId)).size).toBe(5);
    const detail = await json(await app.request(`/api/workspaces/${fx.workspaceId}/aeo?batchId=${batchId}`));
    expect(detail).toMatchObject({ batchId, dimensions: { prompts: 5, engineSlots: 2, samplesPerSlot: 2 },
      summary: { cost: { totalUsd: 0.03, estimatedUsd: 0.015, reportedUsd: 0.015, inputTokens: 140 } } });
    expect(await json(await post({ retryBatchId: batchId }), 202)).toMatchObject({ status: "completed" });
    expect(await json(await post({ requestId, runsPerPrompt: 2 }), 202)).toMatchObject({ status: "completed", batchId });
    expect(await json(await post({ requestId, runsPerPrompt: 3 }), 409)).toMatchObject({ error: { code: "idempotency_conflict" } });
    expect(await api.pgBoss!.findJobs(QUEUES.aeoProbe, { key: fx.workspaceId })).toHaveLength(2);
  }, 40_000);

  it("saves distinct customer questions without any model call, retains previous answers and rejects stale plans", async () => {
    const before = await status();
    const previous = before.nextPlan.questions.map(q => q.id);
    const calls = llm.calls.length;
    const save = (questions: string[], expected = previous) => app.request(`/api/workspaces/${fx.workspaceId}/aeo/questions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ questions, expected }),
    });
    await json(await save(["Best tools?", "best tools"]), 400);
    await json(await save(["Which tools?"], [randomUUID()]), 409);
    const texts = ["పేజీని ఎలా తనిఖీ చేయాలి?", "వ్యాసాన్ని ఎలా మార్చాలి?"];
    const saved = await json<AeoProbeStatus>(await save(texts));
    expect(saved.nextPlan.questions.map(q => q.text)).toEqual(texts);
    expect(saved.nextPlan).toMatchObject({ promptCount: 2, generatePrompts: false });
    expect(saved.batchId).toBe(before.batchId);
    expect(saved.ok).toBe(20);
    await json(await post({ questionIds: previous, runsPerPrompt: 1 }), 409);
    expect(llm.calls).toHaveLength(calls);

    const sent = firstEngine.prompts.length;
    const plan = { requestId: randomUUID(), questionIds: saved.nextPlan.questions.map(q => q.id), runsPerPrompt: 2 };
    const queued = await json<AeoProbeStatus>(await post(plan), 202);
    expect(queued.batchId).not.toBe(before.batchId);
    expect(await waitPhase("completed")).toMatchObject({ batchId: queued.batchId, ok: 8, errors: 0, total: 8 });
    const prompts = firstEngine.prompts.slice(sent);
    expect(prompts).toHaveLength(4);
    for (const text of texts) expect(prompts.filter(p => p.includes(text))).toHaveLength(2);
    expect(llm.calls).toHaveLength(calls);
  }, 30_000);
});
