/** App wiring (health, CORS, errors) + workspace and page routes, against a throwaway workspace in real Postgres. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import type { EngineStatus, WorkflowEngine } from "../worker/engine.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

/** Only the members the health route touches; everything else would throw if called. */
const engineStub = (e: { started: boolean; status?: () => Promise<EngineStatus> }): WorkflowEngine => e as unknown as WorkflowEngine;

const db = getDb();
const app = testApp(db);
const MISSING = "00000000-0000-4000-8000-000000000000";
let fx: SeededApiFixture;

beforeAll(async () => {
  fx = await seedApiFixture(db);
});

afterAll(async () => {
  await cleanupApiFixture(db, fx);
  await closeDb();
});

describe("app wiring", () => {
  it("rejects foreign browser writes before touching workspace data", async () => {
    const res = await app.request(`/api/workspaces/${fx.workspaceId}/settings`, {
      method: "PATCH", headers: { Origin: "https://untrusted.example.com", "Content-Type": "text/plain" },
      body: JSON.stringify({ cooldownDays: 0 }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "origin_not_allowed" } });
    const detail = await (await app.request(`/api/workspaces/${fx.workspaceId}`)).json() as { cooldownDays: number };
    expect(detail.cooldownDays).toBe(28);
  });

  it("allows a configured app origin", async () => {
    const configured = testApp(db, { appBaseUrl: "http://localhost:5273" });
    const res = await configured.request("/api/workspaces", { headers: { Origin: "http://localhost:5273" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5273");
  });

  it("GET /api/health reports db, worker and provider selection", async () => {
    const body = await json<{ status: string; version: string; db: { ok: boolean }; worker: { enabled: boolean }; llm: { selection: string } }>(
      await app.request("/api/health"),
    );
    expect(body.status).toBe("ok");
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.db.ok).toBe(true);
    expect(body.worker.enabled).toBe(false);
    expect(body.llm.selection).toMatch(/LLM provider:/);
  });

  it("reports worker status when an engine is present", async () => {
    const status: EngineStatus = {
      checkedAt: new Date().toISOString(),
      started: true,
      workersRunning: true,
      schema: "pgboss_x",
      queues: {} as EngineStatus["queues"],
      schedules: [],
      deadLetters: [],
    };
    const withEngine = testApp(db, { engine: engineStub({ started: true, status: async () => status }) });
    const body = await json<{ status: string; worker: Record<string, unknown> }>(await withEngine.request("/api/health"));
    expect(body.status).toBe("ok");
    expect(body.worker).toEqual({ enabled: true, started: true, workersRunning: true, schema: "pgboss_x", queues: {}, schedules: 0, deadLetters: 0 });
    const broken = testApp(db, { engine: engineStub({ started: true, status: async () => Promise.reject(new Error("boss down")) }) });
    const degraded = await json<{ status: string; worker: { error: string } }>(await broken.request("/api/health"));
    expect(degraded.status).toBe("degraded");
    expect(degraded.worker.error).toBe("boss down");
    const stopped = await json<{ status: string; worker: { started: boolean } }>(
      await testApp(db, { engine: engineStub({ started: false }) }).request("/api/health"),
    );
    expect(stopped).toMatchObject({ status: "degraded", worker: { started: false } });
  });

  it("answers 503 worker_unavailable on engine routes when no engine runs", async () => {
    const res = await app.request(`/api/workspaces/${fx.workspaceId}/crawl`, { method: "POST", body: "{}" });
    const body = await json<{ error: { code: string } }>(res, 503);
    expect(body.error.code).toBe("worker_unavailable");
  });

  it("allows the Vite dev origins via CORS (incl. preflight) and not others", async () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173"]) {
      const res = await app.request("/api/workspaces", { headers: { Origin: origin } });
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    }
    const pre = await app.request("/api/workspaces", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "PATCH" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toContain("PATCH");
    const evil = await app.request("/api/workspaces", { headers: { Origin: "https://evil.example" } });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("returns uniform JSON errors for unknown routes", async () => {
    const body = await json<{ error: { code: string; message: string } }>(await app.request("/api/nope"), 404);
    expect(body.error.code).toBe("not_found");
  });

  it("returns a generic 500 without internals when a query explodes", async () => {
    const broken = testApp({ ...db, select: () => { throw new Error("boom: secret detail"); } } as unknown as typeof db);
    const res = await broken.request("/api/workspaces");
    const body = await json<{ error: { code: string; message: string } }>(res, 500);
    expect(body).toEqual({ error: { code: "internal_error", message: "internal server error" } });
  });
});

describe("workspaces", () => {
  it("GET /api/workspaces lists the test workspace with counts", async () => {
    const body = await json<{ items: { id: string; pageCount: number; gscModeLabel: string; awaitingApproval: number }[] }>(
      await app.request("/api/workspaces"),
    );
    const ws = body.items.find((w) => w.id === fx.workspaceId);
    expect(ws).toMatchObject({ pageCount: 6, gscModeLabel: "Fixture Replay", awaitingApproval: 1 });
  });

  it("GET /api/workspaces/:ws returns settings, page counts, locks and the latest AEO batch", async () => {
    const body = await json<Record<string, unknown>>(await app.request(`/api/workspaces/${fx.workspaceId}`));
    expect(body).toMatchObject({
      id: fx.workspaceId,
      siteUrl: fx.site.siteUrl,
      gscMode: "fixture_replay",
      gscModeLabel: "Fixture Replay",
      gsc: { mode: "fixture_replay", label: "Fixture Replay", connected: false },
      cmsAdapter: "github_pr",
      cooldownDays: 28,
      schedule: { enabled: false, cron: "0 6 * * 1", maxRuns: 3 },
      pages: { total: 6, byType: { blog: 4, platform: 1, pricing: 1 }, locked: 1 },
      latestAeoBatchId: fx.aeoBatchId,
      runs: { total: 2, byState: { awaiting_approval: 1, published: 1 } },
    });
    expect(JSON.stringify(body)).not.toMatch(/TokenEnc|SecretEnc/);
  });

  it("400s on a malformed id and 404s on an unknown workspace", async () => {
    const bad = await json<{ error: { code: string; details: unknown } }>(await app.request("/api/workspaces/not-a-uuid"), 400);
    expect(bad.error.code).toBe("validation_error");
    await json(await app.request(`/api/workspaces/${MISSING}`), 404);
  });
});

describe("pages", () => {
  type PageList = { items: { id: string; path: string; locked: boolean; inCooldown: boolean; activeRun: { state: string } | null }[]; total: number };

  it("lists pages with pagination and filters", async () => {
    const all = await json<PageList>(await app.request(`/api/workspaces/${fx.workspaceId}/pages?limit=2`));
    expect(all.total).toBe(6);
    expect(all.items).toHaveLength(2);

    const blogs = await json<PageList>(await app.request(`/api/workspaces/${fx.workspaceId}/pages?type=blog`));
    expect(blogs.total).toBe(4);
    const target = blogs.items.find((p) => p.id === fx.targetPageId)!;
    expect(target.activeRun?.state).toBe("awaiting_approval");
    expect(blogs.items.find((p) => p.id === fx.contentDecayPageId)?.inCooldown).toBe(true);

    const locked = await json<PageList>(await app.request(`/api/workspaces/${fx.workspaceId}/pages?locked=true`));
    expect(locked.items.map((p) => p.path)).toEqual(["/pricing"]);

    const q = await json<PageList>(await app.request(`/api/workspaces/${fx.workspaceId}/pages?q=decay`));
    expect(q.items.map((p) => p.id)).toEqual([fx.contentDecayPageId]);

    const past = await json<PageList>(await app.request(`/api/workspaces/${fx.workspaceId}/pages?offset=50`));
    expect(past).toMatchObject({ items: [], total: 6 });
  });

  it("400s on bad filters", async () => {
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/pages?type=nope`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/pages?limit=0`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/pages?locked=maybe`), 400);
  });

  it("GET page detail: sections outline, locks, cooldown, versions, publications", async () => {
    const body = await json<{
      sections: { anchor: string; locked: boolean }[];
      internalLinkCount: number;
      locks: { lockedSections: { anchor: string }[] };
      cooldown: { inCooldown: boolean; cooldownDays: number; cooldownEndsAt: string | null };
      versions: { version: number; source: string }[];
      publications: { id: string; status: string }[];
      runs: { state: string }[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/pages/${fx.contentDecayPageId}`));
    expect(body.sections.map((s) => s.anchor)).toEqual(["__intro", "signs-of-decay"]);
    expect(body.cooldown).toMatchObject({ inCooldown: true, cooldownDays: 28 });
    expect(body.versions.map((v) => v.source)).toEqual(["publish", "pre_publish", "crawl"]);
    expect(body.publications).toEqual([expect.objectContaining({ id: fx.publicationId, status: "published" })]);
    expect(body.runs).toEqual([expect.objectContaining({ state: "published" })]);

    const target = await json<typeof body>(await app.request(`/api/workspaces/${fx.workspaceId}/pages/${fx.targetPageId}`));
    expect(target.sections.find((s) => s.anchor === "get-started")?.locked).toBe(true);
    expect(target.locks.lockedSections.map((s) => s.anchor)).toEqual(["get-started"]);
    expect(target.internalLinkCount).toBe(3);
    expect(target.cooldown.inCooldown).toBe(false);
  });

  it("404s on a page from another workspace", async () => {
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/pages/${MISSING}`), 404);
    await json(await app.request(`/api/workspaces/${MISSING}/pages/${fx.targetPageId}`), 404);
  });
});
