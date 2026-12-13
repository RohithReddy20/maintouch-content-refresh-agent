import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { AppDeps } from "../api/deps.js";
import { describeProviderSelection, checkProviderReadiness } from "../llm/index.js";

const API_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
})();

const errCode = (err: unknown): string =>
  err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "error";

export function healthRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const startedAt = Date.now();
  const providerDescription = describeProviderSelection();
  // Coalesce concurrent probes and avoid launching a CLI on every health poll.
  let readiness: ReturnType<typeof checkProviderReadiness> | undefined;
  let nextProbeAt = 0;

  app.get("/health", async (c) => {
    const t0 = performance.now();
    let db: { ok: boolean; latencyMs: number; error?: string };
    try {
      await deps.db.execute(sql`select 1`);
      db = { ok: true, latencyMs: Math.round(performance.now() - t0) };
    } catch (err) {
      // Never echo driver messages (may include connection details); the code is enough to diagnose.
      db = { ok: false, latencyMs: Math.round(performance.now() - t0), error: `database unreachable (${errCode(err)})` };
    }

    let worker: {
      enabled: boolean;
      started?: boolean;
      workersRunning?: boolean;
      schema?: string;
      queues?: unknown;
      schedules?: number;
      deadLetters?: number;
      error?: string;
      note?: string;
    };
    const engine = deps.engine;
    if (!engine) {
      worker = { enabled: false, started: false, note: "no workflow engine in this process: enqueue/publish routes answer 503" };
    } else if (!engine.started) {
      worker = { enabled: true, started: false, error: "workflow engine is not started" };
    } else {
      try {
        const st = await engine.status();
        worker = {
          enabled: true,
          started: st.started,
          workersRunning: st.workersRunning,
          schema: st.schema,
          queues: st.queues,
          schedules: st.schedules.length,
          deadLetters: st.deadLetters.length,
          ...(st.workersRunning ? {} : { note: "API-only engine (WORKER_ENABLED=false): jobs are enqueued, a worker process runs them" }),
        };
      } catch (err) {
        worker = { enabled: true, started: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!readiness || Date.now() >= nextProbeAt) {
      readiness = checkProviderReadiness(deps.llm?.name ?? null);
      nextProbeAt = Date.now() + 30_000;
    }
    const ok = db.ok && !worker.error;
    return c.json(
      {
        status: ok ? "ok" : "degraded",
        version: API_VERSION,
        time: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        db,
        worker,
        llm: { provider: deps.llm?.name ?? null, selection: providerDescription, readiness: await readiness },
      },
      db.ok ? 200 : 503,
    );
  });

  return app;
}
