import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getDb, closeDb } from "../db/client.js";
import { workspaces } from "../db/schema.js";
import { cleanupFixture, seedFixture } from "../refresh/test-fixtures.js";
import { json, testApp } from "../routes/test-helpers.js";
import { DailyCallLimitError, getCallLimit, requireCallCapacity, reserveCall, setCallLimit } from "./call-limit.js";
import { DbLedgerSink, trackCall, zeroUsage } from "./ledger.js";
import { GeminiProvider } from "./subscription.js";

const db = getDb();
const app = testApp(db);
let ws: string;
beforeEach(async () => { ws = (await seedFixture(db)).workspaceId; });
afterEach(async () => { await cleanupFixture(db, ws); });
afterAll(closeDb);

const costs = async () => json(await app.request(`/api/workspaces/${ws}/costs`));
const counter = async () => {
  const res = await app.request(`/api/workspaces/${ws}/costs/limit`);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return json(res);
};
const update = (limit: unknown, expected: number | null = null) =>
  app.request(`/api/workspaces/${ws}/costs/limit`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit, expected }),
  });

describe("per-site daily request limits", () => {
  it("previews only this website's UTC counter without consuming its last request", async () => {
    await json(await update(1));
    const before = await getCallLimit(db, ws);
    expect(before).toEqual({ limit: 1, used: 0, day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(await Promise.all([counter(), counter()])).toEqual([before, before]);
    await reserveCall(db, ws);
    expect(await counter()).toEqual({ ...before, used: 1 });
    await expect(requireCallCapacity(db, ws)).rejects.toMatchObject({ status: 429 });
    expect((await app.request("/api/workspaces/00000000-0000-4000-8000-000000000000/costs/limit")).status).toBe(404);
  });

  it("serializes competing workers and handles a UTC rollover without resetting usage on an edit", async () => {
    expect((await costs()).callLimit).toMatchObject({ used: 0, limit: null });
    await reserveCall(db, ws);
    expect(await json(await update(3))).toMatchObject({ limit: 3, used: 1 });
    const workers = Array.from({ length: 14 }, () => reserveCall(db, ws));
    const results = await Promise.allSettled(workers);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(2);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(DailyCallLimitError);
    await expect(requireCallCapacity(db, ws)).rejects.toMatchObject({ retryable: false, status: 429 });
    await db.update(workspaces).set({ callDay: "2000-01-01" }).where(eq(workspaces.id, ws));
    expect((await costs()).callLimit).toMatchObject({ used: 0, limit: 3 });
    await reserveCall(db, ws);
    expect(await getCallLimit(db, ws)).toMatchObject({ used: 1, limit: 3 });
  });

  it("allows zero, checks expected values, and rejects malformed or stale updates", async () => {
    for (const bad of [-1, 0.5, "10", 2 ** 31]) expect((await update(bad)).status).toBe(400);
    expect(await json(await update(0))).toMatchObject({ used: 0, limit: 0 });
    expect((await update(null)).status).toBe(409);
    await expect(reserveCall(db, ws)).rejects.toBeInstanceOf(DailyCallLimitError);
    expect(await json(await update(null, 0))).toMatchObject({ used: 0, limit: null });
    await reserveCall(db, ws);
  });

  it("counts a failed dispatch and blocks the next call without a phantom ledger row", async () => {
    await setCallLimit(db, ws, 1, null);
    const identity = { model: "fixture", engine: "local", provider: "mock" };
    let launches = 0;
    const attempt = () => trackCall(new DbLedgerSink(db), { workspaceId: ws, purpose: "other" }, identity,
      async () => { launches++; throw new Error("unavailable"); }, () => ({ ...identity, usage: zeroUsage() }));
    await expect(attempt()).rejects.toThrow("unavailable");
    await expect(attempt()).rejects.toBeInstanceOf(DailyCallLimitError);
    expect(launches).toBe(1);
    expect((await costs()).totals).toMatchObject({ calls: 1, failedCalls: 1 });
  });

  it("preserves the first response's usage when a structured repair cannot start", async () => {
    await setCallLimit(db, ws, 1, null);
    let launches = 0;
    const provider = new GeminiProvider({ ledger: new DbLedgerSink(db), spawner: async () => {
      launches++;
      const stdout = JSON.stringify({ response: "invalid", stats: { models: { gemini: { tokens: { input: 17, candidates: 3 } } } } });
      return { stdout, exitCode: 0, signal: null, stderr: "", durationMs: 1, timedOut: false };
    } });
    await expect(provider.generateStructured({ prompt: "rate", schema: z.object({ rating: z.number() }),
      schemaName: "Rating", meta: { purpose: "other", workspaceId: ws } })).rejects.toMatchObject({ retryable: false });
    expect(launches).toBe(1);
    expect((await costs()).totals).toMatchObject({ calls: 1, failedCalls: 1, inputTokens: 17, outputTokens: 3 });
  });
});
