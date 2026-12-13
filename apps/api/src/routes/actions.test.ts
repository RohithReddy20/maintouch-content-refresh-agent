/**
 * Mutation / ops routes without a workflow engine (engine: null) against a throwaway workspace: input validation,
 * error mapping (503 worker_unavailable, 404, 409, 422), GSC OAuth pages, eval runner + rounds, degraded ops views,
 * and the cron helpers. The engine-backed flow is covered by m2-flow.test.ts.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { nextCronRun } from "./ops.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";
import { cronProblem } from "./workspace-actions.js";

const db = getDb();
const app = testApp(db);
const MISSING = "00000000-0000-4000-8000-000000000000";
let fx: SeededApiFixture;
let emptyEvalsDir: string;

const post = (p: string, body?: unknown, a = app) =>
  a.request(`/api${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });

beforeAll(async () => {
  fx = await seedApiFixture(db);
  emptyEvalsDir = await mkdtemp(path.join(tmpdir(), "maintouch-api-evals-"));
});

afterAll(async () => {
  await cleanupApiFixture(db, fx);
  await rm(emptyEvalsDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  await closeDb();
});

describe("engine-backed routes without an engine", () => {
  it("answer 503 worker_unavailable (after validating the body)", async () => {
    for (const [p, body] of [
      [`/workspaces/${fx.workspaceId}/refresh`, { pageId: fx.targetPageId }],
      [`/workspaces/${fx.workspaceId}/crawl`, {}],
      [`/runs/${fx.runId}/publish`, {}],
      [`/workspaces/${fx.workspaceId}/gsc/sync`, undefined],
    ] as const) {
      const res = await post(p, body);
      expect((await json<{ error: { code: string } }>(res, 503)).error.code).toBe("worker_unavailable");
    }
    expect((await json<{ error: { code: string } }>(await post(`/workspaces/${fx.workspaceId}/refresh`, { limit: 99 }), 400)).error.code).toBe(
      "validation_error",
    );
    expect((await json<{ error: { code: string } }>(await post(`/runs/${fx.runId}/publish`, "{nope"), 400)).error.code).toBe("invalid_json");
  });

  it("settings still save without an engine (schedule reconciliation deferred)", async () => {
    const res = await app.request(`/api/workspaces/${fx.workspaceId}/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmsAdapter: "webhook", webhookUrl: null, scheduleMaxRuns: 1 }),
    });
    const body = await json<{ changed: string[]; schedules: unknown; schedulesNote: string | null; workspace: { cmsAdapter: string } }>(res);
    expect(body).toMatchObject({ schedules: null, schedulesNote: null, workspace: { cmsAdapter: "webhook" } });
    const sched = await json<{ schedulesNote: string }>(
      await app.request(`/api/workspaces/${fx.workspaceId}/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scheduleEnabled: false, cmsAdapter: "github_pr" }),
      }),
    );
    expect(sched.schedulesNote).toMatch(/reconciled when a workflow engine next starts/);
    const bad = await app.request(`/api/workspaces/${fx.workspaceId}/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ webhookUrl: "ftp://x.example/hook" }),
    });
    expect(bad.status).toBe(400);
  });

  it("ops views degrade instead of failing", async () => {
    const rel = await json<{ worker: { available: boolean }; queues: unknown; runs: { byState: Record<string, number> }; steps7d: { attempts: number } }>(
      await app.request(`/api/workspaces/${fx.workspaceId}/reliability`),
    );
    expect(rel).toMatchObject({ worker: { available: false }, queues: null, runs: { byState: { awaiting_approval: 1, published: 1 } } });
    expect(rel.steps7d.attempts).toBeGreaterThan(0);
    const sched = await json<{ engine: { available: boolean; inSync: null } }>(await app.request(`/api/workspaces/${fx.workspaceId}/schedule`));
    expect(sched.engine).toMatchObject({ available: false, inSync: null });
    const health = await json<{ worker: { available: boolean }; alerts: { kind: string }[] }>(await app.request(`/api/workspaces/${fx.workspaceId}/health`));
    expect(health.worker.available).toBe(false);
    expect(health.alerts.map((a) => a.kind)).toContain("gsc_fixture_mode");
    await json(await app.request(`/api/workspaces/${MISSING}/health`), 404);
    await json(await app.request(`/api/workspaces/${MISSING}/alerts`), 404);
  });
});

describe("review routes: validation and error mapping", () => {
  it("maps feedback/publish errors to 400/404/409/422", async () => {
    // zod: edit without text, unknown action
    await json(await post(`/runs/${fx.runId}/hunks/${fx.hunkIds[0]}/review`, { action: "edit" }), 400);
    await json(await post(`/runs/${fx.runId}/hunks/${fx.hunkIds[0]}/review`, { action: "ship-it" }), 400);
    // unknown hunk / run / rule → 404 (ReviewError)
    await json(await post(`/runs/${fx.runId}/hunks/${MISSING}/review`, { action: "approve" }), 404);
    await json(await post(`/runs/${MISSING}/bulk-approve`, {}), 404);
    await json(await post(`/rules/${MISSING}/accept`), 404);
    // review on a published run → 409
    const pub = await json<{ error: { code: string } }>(await post(`/runs/${fx.publishedRunId}/reject`, { reason: "too_aggressive" }), 409);
    expect(pub.error.code).toBe("review_error");
    // preview with nothing approved → 422 (PublishError)
    const prev = await json<{ error: { code: string } }>(await app.request(`/api/runs/${fx.runId}/preview`), 422);
    expect(prev.error.code).toBe("publish_error");
    // rollback: no publications on the awaiting run → 409; unknown run → 404
    expect((await json<{ error: { code: string } }>(await post(`/runs/${fx.runId}/rollback`, {}), 409)).error.code).toBe("nothing_to_rollback");
    await json(await post(`/runs/${MISSING}/rollback`, {}), 404);
  });

  it("bulk-approve refuses hunks the shared gate blocks and dismisses rules", async () => {
    const res = await json<{ approved: string[]; refused: { hunkId: string }[] }>(await post(`/runs/${fx.runId}/bulk-approve`, {}));
    expect(res.approved).toEqual([fx.hunkIds[0]]);
    expect(res.refused.map((r) => r.hunkId)).toEqual([fx.hunkIds[1], fx.hunkIds[2]]);
    const dismissed = await json<{ rule: { status: string } }>(await post(`/rules/${fx.pendingRuleId}/dismiss`));
    expect(dismissed.rule.status).toBe("dismissed");
  });
});

describe("GSC OAuth", () => {
  it("authorize needs Google OAuth configured; returns the consent URL (or redirects) when it is", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
    const off = await json<{ error: { code: string } }>(await app.request(`/api/workspaces/${fx.workspaceId}/gsc/oauth/authorize`), 503);
    expect(off.error.code).toBe("not_configured");

    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client.apps.googleusercontent.com");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
    const on = await json<{ url: string; expiresInSec: number }>(await app.request(`/api/workspaces/${fx.workspaceId}/gsc/oauth/authorize`));
    const u = new URL(on.url);
    expect(u.searchParams.get("client_id")).toBe("test-client.apps.googleusercontent.com");
    expect(u.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/webmasters.readonly");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(on.expiresInSec).toBe(600);
    const redirect = await app.request(`/api/workspaces/${fx.workspaceId}/gsc/oauth/authorize?redirect=true`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
    await json(await app.request(`/api/workspaces/${MISSING}/gsc/oauth/authorize`), 404);
    vi.unstubAllEnvs();
  });

  it("callback answers with an HTML page (escaped) for denials and invalid state", async () => {
    const denied = await app.request(`/api/gsc/oauth/callback?error=access_denied&error_description=${encodeURIComponent("<script>x</script>")}`);
    expect(denied.status).toBe(400);
    expect(denied.headers.get("content-type")).toContain("text/html");
    const html = await denied.text();
    expect(html).toContain("Search Console was not connected");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>x");
    const forged = await app.request(`/api/gsc/oauth/callback?code=abc&state=forged.state`);
    expect(forged.status).toBe(400);
    expect(await forged.text()).toContain("OAuth state");
  });

  it("status reports the mode label and never the tokens", async () => {
    const st = await json<Record<string, unknown>>(await app.request(`/api/workspaces/${fx.workspaceId}/gsc/status`));
    expect(st.queueAvailable).toBe(false);
    expect(await json(await app.request(`/api/workspaces/${fx.workspaceId}/cms/health`))).toMatchObject({ queueAvailable: false });
    expect(st).toMatchObject({ mode: "fixture_replay", label: "Fixture Replay", connected: false });
    expect(JSON.stringify(st)).not.toMatch(/Enc"|refresh_token|access_token/);
  });
});

describe("evals runner + rounds", () => {
  it("runs the deterministic suites by default; judge needs an LLM", async () => {
    const res = await json<{ id: string; suites: string[]; trigger: string; costUsd: number }>(await post(`/workspaces/${fx.workspaceId}/evals/run`, {}));
    expect(res.suites).toEqual(["invariants", "negative_controls", "regressions", "golden"]);
    expect(res).toMatchObject({ trigger: "api", costUsd: 0 });
    const listed = await json<{ items: { id: string }[] }>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/runs`));
    expect(listed.items.map((r) => r.id)).toContain(res.id);
    const judge = await json<{ error: { code: string } }>(await post(`/workspaces/${fx.workspaceId}/evals/run`, { judge: true }), 503);
    expect(judge.error.code).toBe("llm_unavailable");
    await json(await post(`/workspaces/${fx.workspaceId}/evals/run`, { suites: ["vibes"] }), 400);
  });

  it("GET /evals/rounds reads the round comparison (and reports a missing rounds dir as a caveat)", async () => {
    const real = await json<{ rounds: unknown[] }>(await app.request("/api/evals/rounds"));
    expect(real.rounds.length).toBeGreaterThanOrEqual(1);
    const empty = await json<{ rounds: unknown[]; caveats: string[] }>(
      await testApp(db, { evalsDir: emptyEvalsDir }).request("/api/evals/rounds"),
    );
    expect(empty.rounds).toEqual([]);
    expect(empty.caveats[0]).toMatch(/does not exist/);
  });
});

describe("cron helpers", () => {
  it("validates 5-field numeric cron expressions", () => {
    expect(cronProblem("0 6 * * 1")).toBeNull();
    expect(cronProblem("*/15 0-23 1,15 * 0-7")).toBeNull();
    expect(cronProblem("0 6 * *")).toMatch(/5 cron fields/);
    expect(cronProblem("0 24 * * *")).toMatch(/hour out of range/);
    expect(cronProblem("0 6 * * MON")).toMatch(/day of week/);
    expect(cronProblem("5-1 * * * *")).toMatch(/descending/);
  });

  it("computes the next UTC occurrence", () => {
    const from = new Date("2026-12-04T10:00:00Z"); // Friday
    expect(nextCronRun("0 6 * * 1", from)?.toISOString()).toBe("2026-12-07T06:00:00.000Z");
    expect(nextCronRun("0 5 * * *", from)?.toISOString()).toBe("2026-12-05T05:00:00.000Z");
    expect(nextCronRun("*/15 * * * *", from)?.toISOString()).toBe("2026-12-04T10:15:00.000Z");
    expect(nextCronRun("0 0 1 * 0", from)?.toISOString()).toBe("2026-12-06T00:00:00.000Z"); // dom OR dow
  });
});
