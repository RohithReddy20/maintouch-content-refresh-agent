/**
 * WebhookCmsAdapter → real HTTP → in-process server → handleWebhookDelivery, on a throwaway workspace in the real
 * local Postgres. Covers signing, verification, tampering, replay window, retries/backoff, dedupe, rollback.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyHunks, renderSectionsMarkdown, revisionHash, unifiedDiff } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import { pages, webhookDeliveries, workspaces } from "../db/schema.js";
import { decryptSecret } from "../lib/crypto.js";
import type { PageRow, WorkspaceRow } from "../refresh/context.js";
import { isRetryable } from "../refresh/state-machine.js";
import { cannedDraft, cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { contentPathFor } from "./document.js";
import { loadWorkspace, startReceiverServer, type ReceiverServer } from "./test-helpers.js";
import { CmsError, CmsPermanentError, type PublishRequest, type RollbackRequest } from "./types.js";
import { getWebhookSecret, signWebhook, verifyWebhookSignature, WebhookCmsAdapter, type WebhookPayload } from "./webhook.js";
import { getReceiverDocument, handleWebhookDelivery, listWebhookDeliveries } from "./webhook-receiver.js";

const db = getDb();
let fx: SeededFixture;
let ws: WorkspaceRow;
let target: PageRow;
let rx: ReceiverServer;

beforeAll(async () => {
  fx = await seedFixture(db);
  ws = await loadWorkspace(db, fx.workspaceId);
  [target] = (await db.select().from(pages).where(eq(pages.id, fx.targetPageId))) as [PageRow];
  rx = await startReceiverServer(db);
});

afterAll(async () => {
  await rx?.close();
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

function requestFor(runId = crypto.randomUUID()): PublishRequest {
  const hunks = cannedDraft(fx.site, fx.factId).hunks;
  const before = renderSectionsMarkdown(target.h1, target.sections);
  const after = renderSectionsMarkdown(target.h1, applyHunks(target.sections, hunks).sections);
  const rev = revisionHash(hunks);
  return {
    workspaceId: ws.id,
    runId,
    idempotencyKey: `${runId}:${rev}:webhook`,
    revisionHash: rev,
    page: { pageId: target.id, url: target.url, path: target.path, title: target.title, h1: target.h1 },
    before,
    after,
    diff: unifiedDiff(before, after, contentPathFor(target.path)),
    hunks,
    summary: "test publish",
  };
}

const deliveries = (key: string, direction: "inbound" | "outbound") =>
  db
    .select()
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.idempotencyKey, key), eq(webhookDeliveries.direction, direction)))
    .orderBy(webhookDeliveries.createdAt, webhookDeliveries.attempt);

async function postSigned(body: string, opts: { signBody?: string; timestamp?: number; secret?: string; event?: string; key?: string } = {}) {
  const parsed = JSON.parse(body) as WebhookPayload;
  const secret = opts.secret ?? (await getWebhookSecret(db, ws.id))!;
  const ts = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const res = await fetch(rx.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Maintouch-Event": opts.event ?? parsed.event,
      "X-Maintouch-Idempotency-Key": opts.key ?? parsed.idempotencyKey,
      "X-Maintouch-Timestamp": String(ts),
      "X-Maintouch-Signature": signWebhook(secret, ts, opts.signBody ?? body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("HMAC signing helpers", () => {
  it("signs sha256=<hex HMAC(secret, `${ts}.${body}`)> and verifies timing-safely", () => {
    const sig = signWebhook("s3cret", 1_700_000_000, '{"a":1}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature("s3cret", 1_700_000_000, '{"a":1}', sig)).toBe(true);
    expect(verifyWebhookSignature("s3cret", 1_700_000_000, '{"a":2}', sig)).toBe(false);
    expect(verifyWebhookSignature("s3cret", 1_700_000_001, '{"a":1}', sig)).toBe(false);
    expect(verifyWebhookSignature("other", 1_700_000_000, '{"a":1}', sig)).toBe(false);
    expect(verifyWebhookSignature("s3cret", 1_700_000_000, '{"a":1}', sig.slice(0, -2))).toBe(false);
    expect(verifyWebhookSignature("s3cret", 1_700_000_000, '{"a":1}', undefined)).toBe(false);
  });
});

describe("WebhookCmsAdapter ↔ loopback receiver", () => {
  let adapter: WebhookCmsAdapter;
  let req: PublishRequest;
  let ackId: string;

  beforeAll(() => {
    adapter = new WebhookCmsAdapter(db, ws, { url: rx.url, baseDelayMs: 20 });
    req = requestFor();
  });

  it("targets workspace.webhookUrl, else the loopback receiver under API_BASE_URL/PORT", () => {
    expect(new WebhookCmsAdapter(db, { ...ws, webhookUrl: "https://cms.example/hook" }).url).toBe("https://cms.example/hook");
    const prev = { base: process.env.API_BASE_URL, port: process.env.PORT };
    try {
      delete process.env.API_BASE_URL;
      process.env.PORT = "4555";
      expect(new WebhookCmsAdapter(db, ws).url).toBe("http://127.0.0.1:4555/api/webhook-receiver");
      process.env.API_BASE_URL = "http://api.local:9000/";
      expect(new WebhookCmsAdapter(db, ws).url).toBe("http://api.local:9000/api/webhook-receiver");
    } finally {
      if (prev.base === undefined) delete process.env.API_BASE_URL;
      else process.env.API_BASE_URL = prev.base;
      if (prev.port === undefined) delete process.env.PORT;
      else process.env.PORT = prev.port;
    }
  });

  it("publish: generates + stores an encrypted secret, delivers a signed payload the receiver verifies and applies", async () => {
    expect(ws.webhookSecretEnc).toBeNull();
    const res = await adapter.publish(req);
    ackId = res.externalRef;
    expect(res).toMatchObject({ adapterType: "webhook", details: { url: rx.url, attempts: 1, statusCode: 200, reused: false } });

    const [row] = await db.select({ enc: workspaces.webhookSecretEnc }).from(workspaces).where(eq(workspaces.id, ws.id));
    expect(row!.enc).toMatch(/^v1:/);
    const secret = decryptSecret(row!.enc!);
    expect(secret.length).toBeGreaterThanOrEqual(43);
    expect(row!.enc).not.toContain(secret);

    // The wire request carries the contract headers and a signature over "<ts>.<rawBody>".
    const sent = rx.requests.at(-1)!;
    expect(sent.headers["x-maintouch-event"]).toBe("publish");
    expect(sent.headers["x-maintouch-idempotency-key"]).toBe(req.idempotencyKey);
    expect(sent.headers["x-maintouch-signature"]).toBe(signWebhook(secret, sent.headers["x-maintouch-timestamp"]!, sent.rawBody));
    const body = JSON.parse(sent.rawBody) as WebhookPayload;
    expect(Object.keys(body).sort()).toEqual(["diff", "event", "idempotencyKey", "markdown", "page", "revisionHash", "runId", "sentAt", "workspaceId"]);
    expect(body).toMatchObject({ event: "publish", markdown: req.after, diff: req.diff, revisionHash: req.revisionHash, page: req.page });

    const moved = new WebhookCmsAdapter(db, ws, {
      url: "https://changed.example/hook", fetch: async () => { throw new Error("must never send"); }, maxAttempts: 1,
    });
    await expect(moved.publish(req)).rejects.toThrow("original webhook destination");
    const outbound = await deliveries(req.idempotencyKey, "outbound");
    expect(outbound.map((d) => [d.attempt, d.statusCode, d.error])).toEqual([[1, 200, null]]);
    const inbound = await deliveries(req.idempotencyKey, "inbound");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({ id: ackId, signatureValid: true, duplicate: false, statusCode: 200, workspaceId: ws.id });

    const doc = await getReceiverDocument(db, ws.id, target.path);
    expect(doc).toMatchObject({ source: "publish", markdown: req.after, idempotencyKey: req.idempotencyKey, deliveryId: ackId });
  });

  it("re-publishing the same key is idempotent at the sender (no new HTTP request)", async () => {
    const requests = rx.requests.length;
    const again = await adapter.publish(req);
    expect(again.externalRef).toBe(ackId);
    expect(again.details).toMatchObject({ reused: true });
    expect(rx.requests.length).toBe(requests);
    expect(await deliveries(req.idempotencyKey, "outbound")).toHaveLength(1);
  });

  it("a redelivery of the same key + event is acknowledged as duplicate and never re-applied", async () => {
    const original = rx.requests.find((r) => r.headers["x-maintouch-idempotency-key"] === req.idempotencyKey)!;
    const dup = await postSigned(original.rawBody);
    expect(dup).toEqual({ status: 200, body: { ok: true, duplicate: true, ackId, event: "publish" } });

    // Even a validly signed redelivery with a different document under the same key is not applied.
    const altered = JSON.stringify({ ...(JSON.parse(original.rawBody) as WebhookPayload), markdown: "# replaced" });
    expect((await postSigned(altered)).body).toMatchObject({ duplicate: true, ackId });

    const inbound = await deliveries(req.idempotencyKey, "inbound");
    expect(inbound.map((d) => [d.statusCode, d.duplicate, d.signatureValid])).toEqual([
      [200, false, true],
      [200, true, true],
      [200, true, true],
    ]);
    expect(await getReceiverDocument(db, ws.id, target.path)).toMatchObject({ markdown: req.after, deliveryId: ackId });
  });

  it("rejects a tampered body (401), a stale timestamp (401) and malformed payloads (400)", async () => {
    const r = requestFor();
    const payload: WebhookPayload = {
      event: "publish",
      idempotencyKey: r.idempotencyKey,
      workspaceId: ws.id,
      runId: r.runId,
      page: r.page,
      markdown: r.after,
      diff: r.diff,
      revisionHash: r.revisionHash,
      sentAt: new Date().toISOString(),
    };
    const good = JSON.stringify(payload);
    const tampered = JSON.stringify({ ...payload, markdown: `${r.after}\n\nInjected paragraph.` });
    expect(await postSigned(tampered, { signBody: good })).toEqual({ status: 401, body: { ok: false, error: "invalid signature" } });
    expect((await postSigned(good, { secret: "not-the-secret" })).status).toBe(401);
    const stale = await postSigned(good, { timestamp: Math.floor(Date.now() / 1000) - 301 });
    expect(stale.status).toBe(401);
    expect(String(stale.body.error)).toContain("timestamp");
    expect((await postSigned(good, { key: "someone-else" })).status).toBe(400);

    const inbound = await deliveries(r.idempotencyKey, "inbound");
    expect(inbound.map((d) => [d.statusCode, d.signatureValid])).toEqual([
      [401, false], // tampered body
      [401, false], // wrong secret
      [401, true], // valid signature, but outside the replay window
      [400, null], // header/body mismatch
    ]);
    expect(inbound.every((d) => d.workspaceId === ws.id)).toBe(true); // attributed → removed with the workspace
    expect(await getReceiverDocument(db, ws.id, target.path)).toMatchObject({ idempotencyKey: req.idempotencyKey }); // nothing applied

    const handler = (rawBody: string, headers: Record<string, string> = {}) => handleWebhookDelivery(db, { headers, rawBody, url: "test://receiver" });
    expect(await handler("{not json")).toEqual({ status: 400, body: { ok: false, error: "malformed JSON body" } });
    const missing = await handler(JSON.stringify({ event: "publish" }));
    expect(missing.status).toBe(400);
    expect(String((missing.body as { error: string }).error)).toContain("invalid payload");
    const unsigned = await handler(good, { "X-Maintouch-Event": "publish", "X-Maintouch-Idempotency-Key": r.idempotencyKey });
    expect(unsigned.status).toBe(401);
  });

  it("retries 5xx with exponential backoff, logging every attempt, then succeeds", async () => {
    const r = requestFor();
    rx.failNext(503);
    const started = Date.now();
    const res = await adapter.publish(r);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
    expect(res.details).toMatchObject({ attempts: 2, statusCode: 200 });
    const outbound = await deliveries(r.idempotencyKey, "outbound");
    expect(outbound.map((d) => [d.attempt, d.statusCode])).toEqual([
      [1, 503],
      [2, 200],
    ]);
    expect(outbound[0]!.error).toBe("HTTP 503");
    expect(outbound[0]!.responseBody).toContain("injected 503");
  });

  it("retries network errors", async () => {
    const r = requestFor();
    let calls = 0;
    const flaky = new WebhookCmsAdapter(db, ws, {
      url: rx.url,
      baseDelayMs: 1,
      fetch: (input, init) => (++calls === 1 ? Promise.reject(new TypeError("fetch failed")) : fetch(input, init)),
    });
    const res = await flaky.publish(r);
    expect(res.details).toMatchObject({ attempts: 2 });
    const outbound = await deliveries(r.idempotencyKey, "outbound");
    expect(outbound.map((d) => [d.attempt, d.statusCode, d.error])).toEqual([
      [1, null, "TypeError: fetch failed"],
      [2, 200, null],
    ]);
  });

  it("does not retry 4xx (permanent failure, one attempt)", async () => {
    const r = requestFor();
    rx.failNext(410);
    const err = await adapter.publish(r).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CmsPermanentError);
    expect(isRetryable(err)).toBe(false);
    expect((await deliveries(r.idempotencyKey, "outbound")).map((d) => [d.attempt, d.statusCode])).toEqual([[1, 410]]);
  });

  it("gives up after 3 attempts on persistent 5xx with a retryable error", async () => {
    const r = requestFor();
    rx.failNext(500, 502, 503);
    const err = await adapter.publish(r).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CmsError);
    expect(isRetryable(err)).toBe(true);
    expect((await deliveries(r.idempotencyKey, "outbound")).map((d) => [d.attempt, d.statusCode])).toEqual([
      [1, 500],
      [2, 502],
      [3, 503],
    ]);
  });

  it("rollback delivers the restored document; the receiver CMS serves it; repeating is a no-op", async () => {
    const rb: RollbackRequest = {
      workspaceId: ws.id,
      runId: req.runId,
      idempotencyKey: req.idempotencyKey,
      page: req.page,
      publication: { id: crypto.randomUUID(), externalRef: ackId, payload: { revisionHash: req.revisionHash } },
      before: req.before,
      after: req.after,
    };
    const res = await adapter.rollback(rb);
    expect(res.rollbackRef).not.toBe(ackId);
    const sent = JSON.parse(rx.requests.at(-1)!.rawBody) as WebhookPayload;
    expect(sent).toMatchObject({ event: "rollback", markdown: req.before, revisionHash: req.revisionHash });
    expect(sent.diff).toContain(`-**Which tools help keep content fresh for AI search?**`);
    const inbound = await deliveries(req.idempotencyKey, "inbound");
    expect(inbound.filter((d) => d.event === "rollback").map((d) => [d.statusCode, d.duplicate])).toEqual([[200, false]]);

    const requests = rx.requests.length;
    expect((await adapter.rollback(rb)).rollbackRef).toBe(res.rollbackRef);
    expect(rx.requests.length).toBe(requests);
  });

  it("a rollback for a key that was never published is refused with 409 (no retry)", async () => {
    const r = requestFor();
    const err = await adapter
      .rollback({ workspaceId: ws.id, runId: r.runId, idempotencyKey: r.idempotencyKey, page: r.page, publication: { id: crypto.randomUUID(), externalRef: null, payload: null }, before: r.before, after: r.after })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CmsPermanentError);
    expect(String((err as Error).message)).toContain("409");
  });

  it("listWebhookDeliveries filters by workspace, key and direction; healthCheck reports the last delivery", async () => {
    const all = await listWebhookDeliveries(db, { workspaceId: ws.id, limit: 500 });
    expect(all.length).toBeGreaterThan(10);
    const outbound = await listWebhookDeliveries(db, { idempotencyKey: req.idempotencyKey, direction: "outbound" });
    expect(outbound.map((d) => d.event).sort()).toEqual(["publish", "rollback"]);
    expect(outbound.every((d) => d.direction === "outbound")).toBe(true);
    expect(await listWebhookDeliveries(db, { workspaceId: ws.id, limit: 2 })).toHaveLength(2);
    const h = await adapter.healthCheck();
    expect(h).toMatchObject({ adapterType: "webhook", details: { url: rx.url, secretConfigured: true } });
  });
});

describe("receiver document state", () => {
  it("the current document of a path is its latest non-rolled-back publish", async () => {
    const path = "/blogs/receiver-state";
    const page = { pageId: crypto.randomUUID(), url: `${fx.site.siteUrl}${path}`, path, title: "t", h1: "t" };
    const adapter = new WebhookCmsAdapter(db, ws, { url: rx.url, baseDelayMs: 1 });
    const send = (event: "publish" | "rollback", key: string, markdown: string) =>
      adapter.deliver({ event, idempotencyKey: key, workspaceId: ws.id, runId: key.split(":")[0]!, page, markdown, diff: "", revisionHash: "r", sentAt: new Date().toISOString() });
    expect(await getReceiverDocument(db, ws.id, path)).toBeNull();
    await send("publish", "a:r:webhook", "# A");
    await send("publish", "b:r:webhook", "# B");
    expect(await getReceiverDocument(db, ws.id, path)).toMatchObject({ markdown: "# B", source: "publish" });
    await send("rollback", "b:r:webhook", "# A");
    expect(await getReceiverDocument(db, ws.id, path)).toMatchObject({ markdown: "# A", idempotencyKey: "a:r:webhook", source: "publish" });
    await send("rollback", "a:r:webhook", "# original");
    expect(await getReceiverDocument(db, ws.id, path)).toMatchObject({ markdown: "# original", source: "rollback" });
  });
});
