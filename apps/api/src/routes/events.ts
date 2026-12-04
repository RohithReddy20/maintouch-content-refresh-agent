/**
 * SSE: `GET /api/workspaces/:ws/events` streams the workspace's events from the shared LISTEN/NOTIFY subscriber.
 * `event:` = envelope type, `id:` = envelope id, `data:` = the JSON envelope. A comment heartbeat keeps proxies and
 * the browser from timing out; the subscription is dropped when the client disconnects or the server shuts down.
 * Events are not persisted, so there is no Last-Event-ID replay: clients refetch REST state on reconnect.
 */
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AppDeps } from "../api/deps.js";
import { ApiError } from "../api/errors.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { parseParams, WsParams } from "../api/validate.js";
import { getEventSubscriber, type EventEnvelope } from "../events/bus.js";

export const DEFAULT_HEARTBEAT_MS = 15_000;

export function eventRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const log = deps.log ?? console.log;

  app.get("/workspaces/:ws/events", async (c) => {
    const { ws } = parseParams(c, WsParams);
    await requireWorkspace(deps.db, ws);
    const subscriber = deps.subscriber ?? getEventSubscriber();

    // Subscribe BEFORE opening the stream so a LISTEN failure is a proper 503, and buffer anything that arrives
    // before the stream is writable.
    const buffered: EventEnvelope[] = [];
    let forward: ((e: EventEnvelope) => void) | null = null;
    let unsubscribe: () => void;
    try {
      unsubscribe = await subscriber.subscribe(ws, (e) => (forward ? forward(e) : buffered.push(e)));
    } catch {
      throw new ApiError(503, "events_unavailable", "event stream unavailable: could not LISTEN on the database");
    }

    return streamSSE(
      c,
      async (stream) => {
        let chain: Promise<unknown> = Promise.resolve();
        const enqueue = (write: () => Promise<unknown>) => {
          chain = chain.then(write).catch(() => undefined);
        };
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => (finish = resolve));
        const heartbeat = setInterval(
          () => enqueue(() => stream.write(`: heartbeat ${new Date().toISOString()}\n\n`)),
          deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        );
        let stopped = false;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          clearInterval(heartbeat);
          unsubscribe();
          deps.shutdownSignal?.removeEventListener("abort", stop);
          finish();
        };
        try {
          stream.onAbort(stop);
          deps.shutdownSignal?.addEventListener("abort", stop, { once: true });
          if (deps.shutdownSignal?.aborted) stop();

          await stream.write(`retry: 3000\n: connected workspace=${ws}\n\n`);
          forward = (e) => enqueue(() => stream.writeSSE({ event: e.type, id: e.id, data: JSON.stringify(e) }));
          for (const e of buffered.splice(0)) forward(e);

          await finished;
          await chain;
        } finally {
          stop();
        }
      },
      async (err) => {
        log(`[api] SSE stream for workspace ${ws} failed: ${err.message}`);
      },
    );
  });

  return app;
}
