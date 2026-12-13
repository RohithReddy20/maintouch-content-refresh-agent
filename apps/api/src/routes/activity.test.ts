import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { withActiveSite } from "../db/activity.js";
import { refreshRuns, workspaces } from "../db/schema.js";
import { getCallLimit, reserveCall } from "../llm/call-limit.js";
import { MockProvider } from "../llm/mock.js";
import { createRefreshRun } from "../refresh/state-machine.js";
import { testEngine, testSchemaName, dropTestSchema } from "../worker/test-helpers.js";
import { QUEUES } from "../worker/queues.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let site: SeededApiFixture;
beforeEach(async () => { site = await seedApiFixture(db); });
afterEach(async () => { await cleanupApiFixture(db, site); });
afterAll(closeDb);

const activity = (archived: boolean, version = 0, confirmed = true) => ({ archived, version, confirmed });
const endpoint = () => `/api/workspaces/${site.workspaceId}`;
const send = (path: string, body: unknown, api = app, method = "POST") => api.request(path, {
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const save = (archived: boolean, version = 0, api = app) => send(endpoint() + "/activity", activity(archived, version), api);

describe("reversible website archive", () => {
  it("retains history, scopes the change to one site, and never re-enables automation on restore", async () => {
    const other = await seedApiFixture(db);
    try {
      await db.update(workspaces).set({ scheduleEnabled: true, gscMode: "live_oauth", gscPropertyUrl: "sc-domain:example.org",
        gscRefreshTokenEnc: "fixture", dailyCallLimit: 9 }).where(eq(workspaces.id, site.workspaceId));
      await json(await send(endpoint() + "/activity", activity(true, 0, false)), 400);
      const results = await Promise.all([save(true), save(true)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      const saved = await json(await results.find(r => r.status === 200)!);
      expect(saved).toMatchObject({ workspace: { id: site.workspaceId, archivedAt: expect.any(String), activityVersion: 1,
        schedule: { enabled: false }, gsc: { autoSync: false, connected: true } } });
      expect(JSON.stringify(saved)).not.toContain("gscRefreshTokenEnc");
      const list = await json<{ items: { id: string; archivedAt: string | null }[] }>(await app.request("/api/workspaces"));
      expect(list.items.find(s => s.id === other.workspaceId)?.archivedAt).toBeNull();
      expect(list.items.find(s => s.id === site.workspaceId)?.archivedAt).toBeTruthy();
      const review = await json(await app.request(`/api/runs/${site.runId}`));
      expect(review).toMatchObject({ run: { state: "awaiting_approval" } });
      await json(await save(false, 0), 409);
      const restored = await json(await save(false, 1));
      expect(restored).toMatchObject({ workspace: { archivedAt: null, activityVersion: 2, schedule: { enabled: false },
        gsc: { autoSync: false, connected: true } } });
      expect((await getCallLimit(db, site.workspaceId)).limit).toBe(9);
      await json(await save(true, 0), 409);
      await json(await send(endpoint() + "/settings", { name: "Restored website" }, app, "PATCH"));
    } finally {
      await cleanupApiFixture(db, other);
    }
  });

  it("blocks archive during a write or an active refresh while allowing parked drafts", async () => {
    await withActiveSite(db, site.workspaceId, async () => {
      expect(await json(await save(true), 409)).toMatchObject({ error: { code: "website_busy" } });
    });
    await db.update(refreshRuns).set({ state: "publishing" }).where(eq(refreshRuns.id, site.runId));
    await json(await save(true), 409);
    await db.update(refreshRuns).set({ state: "awaiting_approval" }).where(eq(refreshRuns.id, site.runId));
    await json(await save(true));
  });

  it("prevents writes, delivery and model requests even from a stale client", async () => {
    const { workspaceId, runId, pendingRuleId, hunkIds } = site;
    const before = await getCallLimit(db, workspaceId);
    await json(await save(true));
    for (const path of ["/refresh", "/aeo/probe", "/costs/limit", "/gsc/sync", "/brand/facts", "/evals/run", "/crawl", "/onboarding"]) {
      expect(await json(await send(endpoint() + path, {}), 409)).toMatchObject({ error: { code: "website_archived" } });
    }
    for (const path of ["publish", "bulk-approve", "reject", `hunks/${hunkIds[0]}/review`]) {
      await json(await send(`/api/runs/${runId}/${path}`, {}), 409);
    }
    await json(await send(`/api/runs/${site.publishedRunId}/rollback`, {}), 409);
    await json(await send(`/api/rules/${pendingRuleId}/accept`, {}), 409);
    await json(await send(endpoint() + "/settings", { scheduleEnabled: true }, app, "PATCH"), 409);
    await json(await app.request(`/api/runs/${runId}/preview`), 409);
    await json(await app.request(endpoint() + "/gsc/oauth/authorize"), 409);
    await expect(reserveCall(db, workspaceId)).rejects.toMatchObject({ code: "website_archived" });
    expect((await getCallLimit(db, workspaceId)).used).toBe(before.used);
    await expect(createRefreshRun(db, { workspaceId, pageId: site.contentDecayPageId, trigger: "schedule" }))
      .rejects.toMatchObject({ code: "website_archived" });
  });

  it("reconciles both schedules, blocks engine calls and detects queued imports without connecting to providers", async () => {
    const { workspaceId } = site;
    const schema = testSchemaName();
    const llm = new MockProvider();
    const engine = testEngine(db, { schema, llm, workspaceIds: [workspaceId], runWorkers: false });
    const api = testApp(db, { engine, llm });
    await db.update(workspaces).set({ scheduleEnabled: true, gscMode: "live_oauth", gscRefreshTokenEnc: "fixture",
      gscPropertyUrl: "sc-domain:example.org" }).where(eq(workspaces.id, workspaceId));
    await engine.start();
    try {
      expect((await engine.status(workspaceId)).schedules.map(s => s.queue)).toEqual(expect.arrayContaining([QUEUES.gscSync, QUEUES.weekly]));
      const crawl = await engine.enqueueCrawl(workspaceId);
      expect(crawl).toBeTruthy();
      await json(await save(true, 0, api), 409);
      await engine.pgBoss!.cancel(QUEUES.crawl, crawl!);
      await json(await save(true, 0, api));
      expect((await engine.status(workspaceId)).schedules.filter(s => s.workspaceId === workspaceId)).toHaveLength(0);
      await expect(engine.enqueueCrawl(workspaceId)).rejects.toMatchObject({ code: "website_archived" });
      await expect(engine.runWeeklyTick(workspaceId)).rejects.toMatchObject({ code: "website_archived" });
      await expect(engine.enqueueGscSync(workspaceId)).rejects.toMatchObject({ code: "website_archived" });
      await json(await save(false, 1, api));
      expect((await engine.status(workspaceId)).schedules.filter(s => s.workspaceId === workspaceId)).toHaveLength(0);
      await json(await send(endpoint() + "/settings", { gscAutoSync: true }, api, "PATCH"));
      expect((await engine.status(workspaceId)).schedules.map(s => s.queue)).toContain(QUEUES.gscSync);
      expect(llm.calls).toHaveLength(0);
    } finally {
      await engine.stop();
      await dropTestSchema(db, schema);
    }
  });
});
