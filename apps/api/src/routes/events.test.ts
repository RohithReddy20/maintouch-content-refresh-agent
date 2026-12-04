/** SSE: a real EventSubscriber (LISTEN on Postgres) → /api/workspaces/:ws/events, filtered by workspace. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { emitEvent, EventSubscriber } from "../events/bus.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { json, testApp } from "./test-helpers.js";

const db = getDb();
const subscriber = new EventSubscriber();
let fx: SeededFixture;

beforeAll(async () => {
  fx = await seedFixture(db);
});

afterAll(async () => {
  await subscriber.close();
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

/** Drain a byte stream into a growing string in the background (so no read is lost to a timeout race). */
function pump(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state = { text: "", done: false, reader };
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      state.text += decoder.decode(value, { stream: true });
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      state.done = true;
    });
  return state;
}

function parseFrames(text: string) {
  return text
    .split("\n\n")
    .map((f) => f.split("\n").filter((l) => l && !l.startsWith(":")))
    .filter((lines) => lines.some((l) => l.startsWith("data:")))
    .map((lines) => ({
      event: lines.find((l) => l.startsWith("event: "))?.slice(7),
      id: lines.find((l) => l.startsWith("id: "))?.slice(4),
      data: JSON.parse(lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n")) as Record<string, unknown>,
    }));
}

describe("GET /api/workspaces/:ws/events", () => {
  it("streams this workspace's events (event = type, id = envelope id), heartbeats, and unsubscribes on abort", async () => {
    const app = testApp(db, { subscriber, heartbeatMs: 100 });
    const res = await app.request(`/api/workspaces/${fx.workspaceId}/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const stream = pump(res.body!);
    await vi.waitFor(() => expect(stream.text).toContain(": connected"), { timeout: 5000 });
    expect(subscriber.listenerCount).toBe(1);

    const runId = crypto.randomUUID();
    await emitEvent(db, { type: "crawl", workspaceId: crypto.randomUUID(), status: "started" }); // another workspace
    await emitEvent(db, { type: "run.created", workspaceId: fx.workspaceId, runId, pageId: fx.targetPageId, trigger: "manual" });
    await emitEvent(db, { type: "run.state", workspaceId: fx.workspaceId, runId, from: "queued", to: "crawling" });

    await vi.waitFor(() => expect(parseFrames(stream.text)).toHaveLength(2), { timeout: 5000 });
    const [created, state] = parseFrames(stream.text);
    expect(created?.event).toBe("run.created");
    expect(created?.id).toBe(created?.data.id);
    expect(created?.data).toMatchObject({ type: "run.created", workspaceId: fx.workspaceId, runId, pageId: fx.targetPageId });
    expect(state).toMatchObject({ event: "run.state", data: { from: "queued", to: "crawling" } });
    expect(stream.text).not.toContain('"type":"crawl"');

    await vi.waitFor(() => expect(stream.text).toContain(": heartbeat"), { timeout: 5000 });

    await stream.reader.cancel();
    await vi.waitFor(() => expect(subscriber.listenerCount).toBe(0), { timeout: 5000 });
  });

  it("ends open streams when the shutdown signal fires", async () => {
    const shutdown = new AbortController();
    const app = testApp(db, { subscriber, shutdownSignal: shutdown.signal });
    const res = await app.request(`/api/workspaces/${fx.workspaceId}/events`);
    const stream = pump(res.body!);
    await vi.waitFor(() => expect(stream.text).toContain(": connected"), { timeout: 5000 });
    shutdown.abort();
    await vi.waitFor(() => expect(stream.done).toBe(true), { timeout: 5000 });
    expect(subscriber.listenerCount).toBe(0);
  });

  it("404s for an unknown workspace and 400s for a malformed id (no subscription left behind)", async () => {
    const app = testApp(db, { subscriber });
    await json(await app.request(`/api/workspaces/${crypto.randomUUID()}/events`), 404);
    await json(await app.request(`/api/workspaces/nope/events`), 400);
    expect(subscriber.listenerCount).toBe(0);
  });
});
