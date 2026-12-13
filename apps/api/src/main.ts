/**
 * API process entry (`pnpm dev:api` → `tsx src/main.ts`): migrate → workflow engine start → serve on PORT ?? 3001 →
 * graceful SIGINT/SIGTERM shutdown (SSE streams end, HTTP server closes, engine stops, LISTEN client + pool close).
 *
 * WORKER_ENABLED=false starts the engine API-only (pg-boss connection without workers: routes can still enqueue
 * crawls / runs / publishes for a separate worker process). ENGINE_DISABLED=true runs without pg-boss at all
 * (read-only API; enqueue routes answer 503 worker_unavailable).
 */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { closeDb, getDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { closeEventSubscriber, getEventSubscriber } from "./events/bus.js";
import { cancelLocalCliCalls, createLlmProvider, describeProviderSelection } from "./llm/index.js";
import { DbLedgerSink } from "./llm/ledger.js";
import { syncLiveGsc } from "./gsc/sync.js";
import { createApp } from "./server.js";
import { WorkflowEngine } from "./worker/engine.js";

const FORCE_CLOSE_AFTER_MS = 5_000;
const ENGINE_STOP_TIMEOUT_MS = 10_000;
/** Must exceed FORCE_CLOSE_AFTER_MS + ENGINE_STOP_TIMEOUT_MS so a graceful stop is never cut short. */
const HARD_EXIT_AFTER_MS = 25_000;

let engine: WorkflowEngine | null = null;

async function main(): Promise<void> {
  await runMigrations();
  const db = getDb();
  const llm = createLlmProvider({ ledger: new DbLedgerSink(db) });
  console.log(`[api] ${describeProviderSelection()}`);

  if (process.env.ENGINE_DISABLED === "true") {
    console.log("[api] ENGINE_DISABLED=true: no workflow engine (read-only API; enqueue routes answer 503)");
  } else {
    const runWorkers = process.env.WORKER_ENABLED !== "false";
    const started = new WorkflowEngine({ db, llm, runWorkers, gscSync: (d, ws, expectedVersion) => syncLiveGsc(d, ws, { expectedVersion }) });
    engine = started;
    await started.start();
    console.log(`[api] workflow engine started (schema ${started.schema}, ${runWorkers ? "workers running" : "API-only: WORKER_ENABLED=false"})`);
  }

  const shutdown = new AbortController();
  const subscriber = getEventSubscriber();
  const app = createApp({ db, engine, subscriber, llm, shutdownSignal: shutdown.signal });
  const running = engine;

  const port = Number(process.env.PORT ?? 3001);
  const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" }, (info) =>
    console.log(`[api] listening on http://localhost:${info.port}`),
  ) as Server;

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) {
      console.log(`[api] ${signal} again: forcing exit`);
      process.exit(1);
    }
    stopping = true;
    console.log(`[api] ${signal}: shutting down`);
    // A query stuck on a lock would keep pool.end() (and the process) waiting forever.
    setTimeout(() => {
      console.error(`[api] shutdown did not finish within ${HARD_EXIT_AFTER_MS / 1000}s: exiting`);
      process.exit(1);
    }, HARD_EXIT_AFTER_MS).unref();
    shutdown.abort(); // ends open SSE streams
    cancelLocalCliCalls(); // abort queued/active local model children before the worker drains
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), FORCE_CLOSE_AFTER_MS);
    force.unref();
    await closed;
    clearTimeout(force);
    // In-flight steps get up to ENGINE_STOP_TIMEOUT_MS to finish; anything cut off is resumed by the next start's sweep.
    await running?.stop({ graceful: true, timeoutMs: ENGINE_STOP_TIMEOUT_MS }).catch((err: unknown) => {
      console.error(`[api] engine stop failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    await closeEventSubscriber();
    await closeDb();
    console.log("[api] stopped");
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

main().catch(async (err) => {
  console.error("[api] failed to start", err);
  process.exitCode = 1;
  await engine?.stop({ graceful: false }).catch(() => undefined);
  await closeEventSubscriber().catch(() => undefined);
  await closeDb().catch(() => undefined);
});
