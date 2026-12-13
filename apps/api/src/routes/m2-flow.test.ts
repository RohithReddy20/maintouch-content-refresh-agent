/**
 * M2 end to end over HTTP (`app.request`), against real Postgres and a REAL pg-boss WorkflowEngine in an isolated
 * `pgboss_test_<random>` schema scoped to one throwaway workspace. LLM = MockProvider (canned fixture outputs);
 * publishing uses the real github_pr adapter in local-mirror mode (`.data/content-mirror/<testWs>`, removed after).
 *
 * refresh → awaiting_approval → review approve / reject (→ rule + regression case) / edit → accept rule (→ brand v2)
 * → bulk-approve refusal + individual sign-off → preview → publish (+ duplicate requests: exactly one publication) → published
 * → rollback (revert commit, rolled_back) → regressions eval catches the accepted rule; plus settings / schedule
 * sync, health alerts, crawl enqueue (API-only engine), webhook receiver signatures, and SSE run.state events.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JudgeOutput } from "@maintouch/shared";
import { originGit } from "../cms/test-helpers.js";
import { DEFAULT_MIRROR_ROOT, getWebhookSecret, mirrorPaths, signWebhook, WEBHOOK_HEADERS } from "../cms/index.js";
import { closeDb, getDb } from "../db/client.js";
import { cmsPublications, pageVersions, proposedRules, workspaces } from "../db/schema.js";
import { EventSubscriber } from "../events/bus.js";
import { cannedJudge, cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { createApp } from "../server.js";
import type { WorkflowEngine } from "../worker/engine.js";
import { QUEUES } from "../worker/queues.js";
import { dropTestSchema, FixtureLlm, testEngine, testSchemaName } from "../worker/test-helpers.js";
import { json, noopLog } from "./test-helpers.js";

const db = getDb();
const schema = testSchemaName();
const apiOnlySchema = testSchemaName();
const llm = new FixtureLlm();
const subscriber = new EventSubscriber();
let fx: SeededFixture;
let engine: WorkflowEngine;
let app: ReturnType<typeof createApp>;
let sse: ReturnType<typeof pump>;

/** The judge rejects hunk 1 ("too_aggressive"): one pending hunk the gate must refuse. */
function judgeWithReject(): JudgeOutput {
  const j = cannedJudge(3);
  return {
    ...j,
    hunkVerdicts: j.hunkVerdicts.map((v) =>
      v.hunkIndex === 1 ? { ...v, verdict: "reject" as const, reasonCode: "too_aggressive", note: "rewrites the intro framing" } : v,
    ),
  };
}

function pump(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state = { text: "", reader };
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      state.text += decoder.decode(value, { stream: true });
    }
  })().catch(() => undefined);
  return state;
}

function sseEvents(text: string): Record<string, unknown>[] {
  return text
    .split("\n\n")
    .map((f) => f.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n"))
    .filter(Boolean)
    .map((d) => JSON.parse(d) as Record<string, unknown>);
}

const req = (p: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) =>
  app.request(`/api${p}`, {
    method: init?.method ?? "GET",
    headers: { "content-type": "application/json", ...init?.headers },
    ...(init?.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
  });

async function waitForState(runId: string, states: string[], timeoutMs = 40_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const d = await json<{ run: { state: string; error: string | null } }>(await req(`/runs/${runId}`));
    last = d.run.state;
    if (states.includes(last)) return last;
    if (last === "failed") throw new Error(`run ${runId} failed: ${d.run.error}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for run ${runId} to reach ${states.join("|")} (last: ${last})`);
}

const mirrorBase = () => mirrorPaths(DEFAULT_MIRROR_ROOT, fx.workspaceId).base;

beforeAll(async () => {
  // Never let a developer's GitHub credentials turn this into a remote PR: force the local mirror mode.
  vi.stubEnv("GITHUB_TOKEN", "");
  vi.stubEnv("GITHUB_REPO", "");
  fx = llm.add(await seedFixture(db), (call) => (call.purpose === "judge" ? judgeWithReject() : undefined));
  engine = testEngine(db, { schema, llm: llm.provider, workspaceIds: [fx.workspaceId] });
  await engine.start();
  app = createApp({ db, engine, subscriber, llm: llm.provider, log: noopLog, heartbeatMs: 60_000 });
  const res = await req(`/workspaces/${fx.workspaceId}/events`);
  expect(res.status).toBe(200);
  sse = pump(res.body!);
  await vi.waitFor(() => expect(sse.text).toContain(": connected"), { timeout: 5000 });
}, 30_000);

afterAll(async () => {
  await sse?.reader.cancel().catch(() => undefined);
  await engine?.stop({ graceful: false }).catch(() => undefined);
  await subscriber.close();
  if (fx) {
    await cleanupFixture(db, fx.workspaceId);
    const base = path.resolve(mirrorBase());
    // Only ever this test workspace's own mirror directory.
    if (base.startsWith(path.resolve(DEFAULT_MIRROR_ROOT) + path.sep) && base.endsWith(fx.workspaceId)) {
      await rm(base, { recursive: true, force: true });
    }
  }
  await dropTestSchema(db, schema);
  await dropTestSchema(db, apiOnlySchema);
  vi.unstubAllEnvs();
  await closeDb();
}, 30_000);

describe("settings, schedule, health", () => {
  it("PATCH settings validates, saves and reconciles the pg-boss schedules", async () => {
    const ws = fx.workspaceId;
    const bad = await json<{ error: { code: string; details: { path: string; message: string }[] } }>(
      await req(`/workspaces/${ws}/settings`, { method: "PATCH", body: { scheduleCron: "61 * * * *" } }),
      400,
    );
    expect(bad.error.details[0]?.message).toMatch(/minute out of range/);
    await json(await req(`/workspaces/${ws}/settings`, { method: "PATCH", body: {} }), 400);
    await json(await req(`/workspaces/${ws}/settings`, { method: "PATCH", body: { nope: 1 } }), 400);

    const on = await json<{ changed: string[]; schedules: { scheduled: { queue: string; key: string; cron: string }[] }; workspace: Record<string, unknown> }>(
      await req(`/workspaces/${ws}/settings`, {
        method: "PATCH",
        body: { scheduleEnabled: true, scheduleCron: "0  6 * *   1", scheduleMaxRuns: 2, cooldownDays: 21, diffBudget: 0.4 },
      }),
    );
    expect(on.changed.sort()).toEqual(["cooldownDays", "diffBudget", "scheduleCron", "scheduleEnabled", "scheduleMaxRuns"]);
    expect(on.schedules.scheduled).toContainEqual({ queue: QUEUES.weekly, key: ws, cron: "0 6 * * 1" });
    expect(on.workspace).toMatchObject({ cooldownDays: 21, diffBudget: 0.4, schedule: { enabled: true, cron: "0 6 * * 1", maxRuns: 2 } });

    const sched = await json<{ enabled: boolean; nextRunAt: string; engine: { inSync: boolean; weekly: { cron: string } } }>(
      await req(`/workspaces/${ws}/schedule`),
    );
    expect(sched.enabled).toBe(true);
    expect(sched.engine).toMatchObject({ inSync: true, weekly: { cron: "0 6 * * 1" } });
    const next = new Date(sched.nextRunAt);
    expect([next.getUTCDay(), next.getUTCHours(), next.getUTCMinutes()]).toEqual([1, 6, 0]);

    const off = await json<{ schedules: { unscheduled: { queue: string; key: string }[] } }>(
      await req(`/workspaces/${ws}/settings`, { method: "PATCH", body: { scheduleEnabled: false, cooldownDays: 28 } }),
    );
    expect(off.schedules.unscheduled).toContainEqual({ queue: QUEUES.weekly, key: ws });
    expect((await json<{ engine: { inSync: boolean; weekly: unknown } }>(await req(`/workspaces/${ws}/schedule`))).engine).toEqual(
      expect.objectContaining({ inSync: true, weekly: null }),
    );
  });

  it("health + alerts: live GSC mode without a token raises a critical alert; reliability/cms health respond", async () => {
    const ws = fx.workspaceId;
    const mode = await json<{ status: { mode: string; label: string }; schedules: { scheduled: { queue: string }[] } }>(
      await req(`/workspaces/${ws}/gsc/mode`, { method: "POST", body: { mode: "live_oauth" } }),
    );
    expect(mode.status).toMatchObject({ mode: "live_oauth", label: "Live GSC OAuth" });
    expect(mode.schedules.scheduled.map((s) => s.queue)).not.toContain(QUEUES.gscSync);

    const alerts = await json<{ status: string; counts: { critical: number }; alerts: { kind: string; severity: string }[] }>(
      await req(`/workspaces/${ws}/alerts?severity=critical`),
    );
    expect(alerts.status).toBe("critical");
    expect(alerts.alerts.map((a) => a.kind)).toContain("gsc_token_missing");
    expect(alerts.alerts.every((a) => a.severity === "critical")).toBe(true);
    const sync = await json<{ error: { code: string } }>(await req(`/workspaces/${ws}/gsc/sync`, { method: "POST" }), 409);
    expect(sync.error.code).toBe("gsc_not_connected");

    await json(await req(`/workspaces/${ws}/settings`, { method: "PATCH", body: { gscMode: "fixture_replay" } }));
    const health = await json<{ status: string; gsc: { mode: string }; alerts: { kind: string }[]; worker: { available: boolean } }>(
      await req(`/workspaces/${ws}/health`),
    );
    expect(health.gsc.mode).toBe("fixture_replay");
    expect(health.alerts.map((a) => a.kind)).not.toContain("gsc_token_missing");
    expect(health.worker.available).toBe(true);

    const rel = await json<{ worker: { available: boolean; workersRunning: boolean }; queues: Record<string, unknown> }>(
      await req(`/workspaces/${ws}/reliability`),
    );
    expect(rel.worker).toMatchObject({ available: true, workersRunning: true });
    expect(Object.keys(rel.queues)).toContain(QUEUES.advance);
    const cms = await json<{ activeAdapter: string; adapters: { adapterType: string; mode: string }[] }>(await req(`/workspaces/${ws}/cms/health`));
    expect(cms.activeAdapter).toBe("github_pr");
    expect(cms.adapters.map((a) => [a.adapterType, a.mode])).toEqual([["github_pr", "local"], ["webhook", "signed_webhook"]]);
  });

  it("crawl: off-site URLs are refused; an API-only engine (WORKER_ENABLED=false) enqueues without running", async () => {
    const ws = fx.workspaceId;
    const off = await json<{ error: { code: string } }>(
      await req(`/workspaces/${ws}/crawl`, { method: "POST", body: { urls: ["https://evil.example/x"] } }),
      400,
    );
    expect(off.error.code).toBe("invalid_urls");

    const apiOnly = testEngine(db, { schema: apiOnlySchema, llm: llm.provider, workspaceIds: [ws], runWorkers: false });
    await apiOnly.start();
    try {
      const apiApp = createApp({ db, engine: apiOnly, subscriber, log: noopLog });
      const res = await apiApp.request(`/api/workspaces/${ws}/crawl`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ urls: ["/blogs/content-decay"] }),
      });
      const body = await json<{ jobId: string; scope: string; urls: string[] }>(res, 202);
      expect(body).toMatchObject({ scope: "urls", urls: [fx.site.urls.contentDecay] });
      expect((await apiOnly.status(ws)).queues[QUEUES.crawl]).toMatchObject({ queued: 1, active: 0 });
    } finally {
      await apiOnly.stop({ graceful: false });
    }
  });
});

it("removes just the confirmed connection, reconciles sync schedules and refuses reuse", async () => {
  const ws = fx.workspaceId;
  const endpoint = `/workspaces/${ws}/gsc`;
  await db.update(workspaces).set({ gscMode: "live_oauth", gscRefreshTokenEnc: "fixture",
    gscPropertyUrl: "sc-domain:example.org" }).where(eq(workspaces.id, ws));
  const schedules = await engine.syncSchedules();
  expect(schedules.scheduled.some(s => s.queue === QUEUES.gscSync && s.key === ws)).toBe(true);
  const before = await json<{ connectionVersion: number }>(await req(endpoint + "/status"));
  const send = (connectionVersion: number, confirmed = true) =>
    req(endpoint + "/disconnect", { method: "POST", body: { connectionVersion, confirmed } });
  await json(await send(before.connectionVersion, false), 400);
  await json(await send(before.connectionVersion + 1), 409);
  expect(await json(await send(before.connectionVersion))).toMatchObject({
    status: { mode: "live_oauth", connected: false, propertyUrl: null }, schedulePending: false,
  });
  await json(await send(before.connectionVersion), 409);
  const after = await json(await req(`/workspaces/${ws}/schedule`));
  expect(after).toMatchObject({ gscSync: { enabled: false, cron: null }, engine: { inSync: true } });
  await json(await req(endpoint + "/sync", { method: "POST" }), 409);
  await json(await req(endpoint + "/mode", { method: "POST", body: { mode: "fixture_replay" } }));
});

describe("refresh → review → publish → rollback", () => {
  let runId: string;
  let hunkIds: string[];
  let ruleId: string;
  let evalCaseId: string;

  it("refuses doomed refreshes up front (locked page, override without page)", async () => {
    const ws = fx.workspaceId;
    const locked = await json<{ error: { code: string; details: { violations: string[] } } }>(
      await req(`/workspaces/${ws}/refresh`, { method: "POST", body: { pageId: fx.pricingPageId } }),
      422,
    );
    expect(locked.error.code).toBe("guard_violation");
    expect(locked.error.details.violations.join(" ")).toMatch(/locked/);
    await json(await req(`/workspaces/${ws}/refresh`, { method: "POST", body: { overrideCooldown: true } }), 400);
  });

  it("POST refresh {pageId} drives a real run to awaiting_approval; a second request hits the run lock", async () => {
    const ws = fx.workspaceId;
    const started = await json<{ started: { runId: string; jobId: string; pageId: string }[] }>(
      await req(`/workspaces/${ws}/refresh`, { method: "POST", body: { pageId: fx.targetPageId } }),
      202,
    );
    expect(started.started).toHaveLength(1);
    runId = started.started[0]!.runId;
    expect(started.started[0]).toMatchObject({ pageId: fx.targetPageId, jobId: expect.stringMatching(/^[0-9a-f-]{36}$/) });

    const again = await json<{ error: { code: string } }>(
      await req(`/workspaces/${ws}/refresh`, { method: "POST", body: { pageId: fx.targetPageId } }),
      409,
    );
    expect(again.error.code).toBe("run_lock_error");

    expect(await waitForState(runId, ["awaiting_approval"])).toBe("awaiting_approval");
  }, 60_000);

  it("run detail shows the shared gate; bulk-approve without override approves exactly bulkApprovableHunkIds", async () => {
    const d = await json<{
      hunks: { id: string; reviewStatus: string; approvalEligibility: { eligible: boolean; reasons: string[] } }[];
      approval: { bulkApprovableHunkIds: string[]; source: string; error: string | null };
    }>(await req(`/runs/${runId}`));
    hunkIds = d.hunks.map((h) => h.id);
    expect(hunkIds).toHaveLength(3);
    expect(d.approval.source).toBe("feedback.runApprovalEligibility");
    expect(d.approval.error).toBeNull();
    expect(d.hunks[1]!.approvalEligibility).toMatchObject({ eligible: false, reasons: [expect.stringMatching(/judge verdict "reject"/)] });
    expect(d.approval.bulkApprovableHunkIds).toEqual([hunkIds[0], hunkIds[2]]);

    // Approve only hunk 0 here (hunk 2 is rejected below) — bulk refusal of hunk 1 is checked after the reject.
    const approve = await json<{ hunk: { reviewStatus: string } }>(
      await req(`/runs/${runId}/hunks/${hunkIds[0]}/review`, { method: "POST", body: { action: "approve" } }),
    );
    expect(approve.hunk.reviewStatus).toBe("approved");
  });

  it("rejecting a hunk proposes a rule + regression case, visible through the read routes", async () => {
    const missingReason = await json<{ error: { code: string } }>(
      await req(`/runs/${runId}/hunks/${hunkIds[2]}/review`, { method: "POST", body: { action: "reject" } }),
      400,
    );
    expect(missingReason.error.code).toBe("validation_error");

    const rej = await json<{
      hunk: { reviewStatus: string; rejectionReason: string };
      rule: { id: string; status: string; ruleType: string; rulePayload: { op: string; pattern?: string } };
      evalCase: { id: string; kind: string };
    }>(
      await req(`/runs/${runId}/hunks/${hunkIds[2]}/review`, {
        method: "POST",
        body: { action: "reject", reason: "unverified_claim", note: 'We cannot promise "as soon as rankings start to decay" timing.' },
      }),
    );
    expect(rej.hunk).toMatchObject({ reviewStatus: "rejected", rejectionReason: "unverified_claim" });
    expect(rej.rule).toMatchObject({ status: "pending", ruleType: "banned_claim", rulePayload: { op: "add_banned_claim" } });
    expect(rej.evalCase.kind).toBe("regression");
    ruleId = rej.rule.id;
    evalCaseId = rej.evalCase.id;

    const rules = await json<{ items: { id: string; status: string }[] }>(await req(`/workspaces/${fx.workspaceId}/rules?status=pending`));
    expect(rules.items.map((r) => r.id)).toContain(ruleId);
    const cases = await json<{ items: { id: string }[] }>(await req(`/workspaces/${fx.workspaceId}/evals/cases?kind=regression`));
    expect(cases.items.map((c) => c.id)).toContain(evalCaseId);
  });

  it("accepting the rule creates brand profile v2 with the banned claim; deciding twice is a 409", async () => {
    const acc = await json<{ rule: { status: string; appliedProfileId: string }; profile: { id: string; version: number } }>(
      await req(`/rules/${ruleId}/accept`, { method: "POST" }),
    );
    expect(acc.rule.status).toBe("accepted");
    expect(acc.profile.version).toBe(2);
    expect((await json<{ error: { code: string } }>(await req(`/rules/${ruleId}/dismiss`, { method: "POST" }), 409)).error.code).toBe("review_error");

    const versions = await json<{ items: { version: number; active: boolean }[] }>(await req(`/workspaces/${fx.workspaceId}/brand/versions`));
    expect(versions.items.find((v) => v.active)?.version).toBe(2);
    const banned = await json<{ items: { pattern: string; fromRule: { id: string } | null }[] }>(
      await req(`/workspaces/${fx.workspaceId}/brand/banned-claims`),
    );
    expect(banned.items.some((b) => b.fromRule?.id === ruleId && /rankings start to decay/i.test(b.pattern))).toBe(true);
  });

  it("bulk-approve requires individual review and exact sign-off on saved edits", async () => {
    const refused = await json<{ approved: string[]; refused: { hunkId: string; reasons: string[] }[] }>(
      await req(`/runs/${runId}/bulk-approve`, { method: "POST", body: {} }),
    );
    expect(refused.approved).toEqual([]);
    expect(refused.refused).toEqual([{ hunkId: hunkIds[1], reasons: [expect.stringMatching(/judge verdict "reject"/)] }]);
    const detail = await json<{ approval: { bulkApprovableHunkIds: string[] } }>(await req(`/runs/${runId}`));
    expect(detail.approval.bulkApprovableHunkIds).toEqual([]); // badge and bulk action agree

    await json(await req(`/runs/${runId}/bulk-approve`, { method: "POST", body: { hunkIds: [hunkIds[1]], override: true } }), 400);

    const edited = await json<{ hunk: { reviewStatus: string; editedText: string } }>(
      await req(`/runs/${runId}/hunks/${hunkIds[1]}/review`, {
        method: "POST",
        body: { action: "edit", editedText: "Many marketing teams still rely on manual content audits to keep their pages current." },
      }),
    );
    expect(edited.hunk.reviewStatus).toBe("edited");
    const before = await json<{ approved: number; diff: string; previewToken: string }>(await req(`/runs/${runId}/preview`));
    expect(before.approved).toBe(1);
    expect(before.diff).not.toContain(edited.hunk.editedText);
    expect(before).toMatchObject({ pending: 1, rejected: 1, unfinished: [{ id: hunkIds[1], status: "edited", text: edited.hunk.editedText }] });
    const publish = (body: object) => req(`/runs/${runId}/publish`, { method: "POST", body });
    await json(await publish({ previewToken: before.previewToken }), 409);
    await json(await publish({ leaveOutUnfinished: true }), 409);
    let reviewVersion = 1;
    const change = (editedText: string) => req(`/runs/${runId}/hunks/${hunkIds[1]}/review`, {
      method: "POST", body: { action: "edit", editedText, reviewVersion: reviewVersion++ },
    });
    await json(await change("Many marketing teams still rely on manual content audits."));
    // Identical approved diff, but the unsent text in a second tab has changed.
    await json(await publish({ leaveOutUnfinished: true, previewToken: before.previewToken }), 409);
    await json(await change(edited.hunk.editedText));
    await json(await req(`/runs/${runId}/hunks/${hunkIds[1]}/review`, {
      method: "POST", body: { action: "approve", editedText: edited.hunk.editedText, reviewVersion },
    }));
  });

  it("preview → publish (202) → duplicate requests never create a second publication → published", async () => {
    const preview = await json<{ adapterType: string; mode: string; diff: string; ok: boolean; approved: number }>(await req(`/runs/${runId}/preview`));
    expect(preview).toMatchObject({ adapterType: "github_pr", mode: "local", ok: true, approved: 2 });
    expect(preview.diff).toMatch(/^\+.*Many marketing teams still rely on manual content audits to keep their pages current\.$/m);

    const first = await json<{ state: string; alreadyPublished: boolean; idempotencyKey: string; jobId: string }>(
      await req(`/runs/${runId}/publish`, { method: "POST", body: {} }),
      202,
    );
    expect(first).toMatchObject({ state: "publishing", alreadyPublished: false });
    expect(first.idempotencyKey).toMatch(new RegExp(`^${runId}:[0-9a-f]{64}:github_pr$`));
    const dup = await json<{ alreadyPublished: boolean; state: string }>(await req(`/runs/${runId}/publish`, { method: "POST", body: {} }), 200);
    expect(dup.alreadyPublished).toBe(true);

    expect(await waitForState(runId, ["published"])).toBe("published");
    const after = await json<{ alreadyPublished: boolean; state: string; jobId: string | null }>(
      await req(`/runs/${runId}/publish`, { method: "POST", body: {} }),
      200,
    );
    expect(after).toMatchObject({ alreadyPublished: true, state: "published", jobId: null });
    await new Promise((r) => setTimeout(r, 1200)); // > 2 poll intervals: nothing else may run

    const [{ n }] = (await db
      .select({ n: sql<number>`count(*)::int` })
      .from(cmsPublications)
      .where(eq(cmsPublications.refreshRunId, runId))) as [{ n: number }];
    expect(n).toBe(1);
    const pubs = await json<{ items: { status: string; externalRef: string; idempotencyKey: string }[] }>(await req(`/runs/${runId}/publications`));
    expect(pubs.items).toHaveLength(1);
    expect(pubs.items[0]).toMatchObject({ status: "published", idempotencyKey: first.idempotencyKey });
    const log = await originGit(DEFAULT_MIRROR_ROOT, fx.workspaceId, ["log", "--format=%H %s", "-3", "refs/heads/main"]);
    expect(log.split("\n")[0]).toContain(pubs.items[0]!.externalRef);
  }, 60_000);

  it("rollback reverts the merge (revert commit), marks rolled_back, and is idempotent", async () => {
    const rb = await json<{ status: string; duplicate: boolean; rollbackRef: string; publication: { status: string } }>(
      await req(`/runs/${runId}/rollback`, { method: "POST", body: {} }),
    );
    expect(rb).toMatchObject({ status: "rolled_back", duplicate: false, publication: { status: "rolled_back" } });
    const head = await originGit(DEFAULT_MIRROR_ROOT, fx.workspaceId, ["log", "--format=%H%n%B", "-1", "refs/heads/main"]);
    expect(head).toContain(rb.rollbackRef);
    expect(head).toMatch(/^Revert "/m);
    const again = await json<{ duplicate: boolean }>(await req(`/runs/${runId}/rollback`, { method: "POST", body: {} }));
    expect(again.duplicate).toBe(true);
    const snaps = await db
      .select({ source: pageVersions.source })
      .from(pageVersions)
      .where(and(eq(pageVersions.pageId, fx.targetPageId), eq(pageVersions.refreshRunId, runId)));
    expect(snaps.map((s) => s.source).sort()).toEqual(["pre_publish", "publish", "rollback"]);
    await json(await req(`/runs/${runId}/rollback`, { method: "POST", body: { publicationId: crypto.randomUUID() } }), 404);
  });

  it("the regressions eval shows the accepted rule's case caught deterministically", async () => {
    const res = await json<{
      passed: boolean;
      suites: string[];
      results: { regressions: { caseId: string; ruleId: string; ruleStatus: string; status: string }[] };
    }>(await req(`/workspaces/${fx.workspaceId}/evals/run`, { method: "POST", body: { suites: ["regressions"] } }));
    expect(res.suites).toEqual(["regressions"]);
    const mine = res.results.regressions.find((r) => r.caseId === evalCaseId);
    expect(mine).toMatchObject({ ruleId, ruleStatus: "accepted", status: "caught_deterministically" });
    expect(res.passed).toBe(true);
    const [rule] = await db.select({ status: proposedRules.status }).from(proposedRules).where(eq(proposedRules.id, ruleId));
    expect(rule?.status).toBe("accepted");
  });

  it("SSE delivered the run's state transitions, reviews, rule decision, publication and rollback", async () => {
    await vi.waitFor(
      () => expect(sseEvents(sse.text).some((e) => e.type === "rollback" && e.runId === runId)).toBe(true),
      { timeout: 5000 },
    );
    const evs = sseEvents(sse.text).filter((e) => e.workspaceId === fx.workspaceId);
    const transitions = evs.filter((e) => e.type === "run.state" && e.runId === runId).map((e) => `${String(e.from)}→${String(e.to)}`);
    expect(transitions).toEqual([
      "queued→crawling",
      "crawling→prioritizing",
      "prioritizing→drafting",
      "drafting→verifying_claims",
      "verifying_claims→evaluating",
      "evaluating→awaiting_approval",
      "awaiting_approval→publishing",
      "publishing→published",
    ]);
    const types = new Set(evs.map((e) => e.type));
    for (const t of ["run.created", "run.step", "hunk.reviewed", "rule.proposed", "rule.decided", "publication", "rollback", "health"]) {
      expect(types).toContain(t);
    }
  });
});

describe("webhook receiver", () => {
  it("accepts a correctly signed delivery once, dedupes the redelivery, rejects bad signatures", async () => {
    const ws = fx.workspaceId;
    const secret = (await getWebhookSecret(db, ws, { create: true }))!;
    const key = `${crypto.randomUUID()}:${"a".repeat(64)}:webhook`;
    const raw = JSON.stringify({
      event: "publish",
      idempotencyKey: key,
      workspaceId: ws,
      runId: crypto.randomUUID(),
      page: { pageId: fx.targetPageId, url: fx.site.urls.target, path: "/blogs/answer-engine-optimization-guide", title: "t", h1: "h" },
      markdown: "# Hello\n",
      diff: "",
      revisionHash: "a".repeat(64),
      sentAt: new Date().toISOString(),
    });
    const ts = Math.floor(Date.now() / 1000);
    const headers = (sig: string, t = ts) => ({
      [WEBHOOK_HEADERS.event]: "publish",
      [WEBHOOK_HEADERS.idempotencyKey]: key,
      [WEBHOOK_HEADERS.timestamp]: String(t),
      [WEBHOOK_HEADERS.signature]: sig,
    });

    const ok = await json<{ ok: boolean; duplicate: boolean; ackId: string }>(
      await req("/webhook-receiver", { method: "POST", body: raw, headers: headers(signWebhook(secret, ts, raw)) }),
    );
    expect(ok).toMatchObject({ ok: true, duplicate: false });
    const dup = await json<{ duplicate: boolean; ackId: string }>(
      await req("/webhook-receiver", { method: "POST", body: raw, headers: headers(signWebhook(secret, ts, raw)) }),
    );
    expect(dup).toMatchObject({ duplicate: true, ackId: ok.ackId });
    const bad = await json<{ ok: boolean; error: string }>(
      await req("/webhook-receiver", { method: "POST", body: raw, headers: headers(signWebhook("wrong-secret", ts, raw)) }),
      401,
    );
    expect(bad).toEqual({ ok: false, error: "invalid signature" });
    const stale = ts - 3600;
    await json(await req("/webhook-receiver", { method: "POST", body: raw, headers: headers(signWebhook(secret, stale, raw), stale) }), 401);
    // A body that differs by one byte from what was signed is rejected (raw bytes are verified, not re-serialized JSON).
    await json(await req("/webhook-receiver", { method: "POST", body: `${raw} `, headers: headers(signWebhook(secret, ts, raw)) }), 401);

    const deliveries = await json<{ items: { statusCode: number; duplicate: boolean; signatureValid: boolean | null }[] }>(
      await req(`/webhook-receiver/deliveries?workspaceId=${ws}&idempotencyKey=${encodeURIComponent(key)}`),
    );
    expect(deliveries.items).toHaveLength(5);
    expect(deliveries.items.filter((d) => d.statusCode === 200)).toHaveLength(2);
    const docs = await json<{ items: { path: string; markdown: string; source: string }[] }>(
      await req(`/webhook-receiver/documents?workspaceId=${ws}`),
    );
    expect(docs.items).toEqual([expect.objectContaining({ path: "/blogs/answer-engine-optimization-guide", markdown: "# Hello\n", source: "publish" })]);
  });
});
