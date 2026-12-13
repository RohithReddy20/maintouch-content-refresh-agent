/**
 * Operations views: workspace health + alerts (C's monitor, dead letters from the engine), reliability (queues,
 * dead letters, recent failures, retries), schedule (cron, next tick, pg-boss state) and CMS adapter health.
 * All read-only; routes degrade (never 503) when no engine runs in this process.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { runningEngine, type AppDeps } from "../api/deps.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { iso } from "../api/serialize.js";
import { parseParams, parseQuery, queryBool, WsParams } from "../api/validate.js";
import { createCmsAdapter, type CmsHealth } from "../cms/index.js";
import { CMS_ADAPTER_TYPES, pages, refreshRuns, runSteps } from "../db/schema.js";
import { computeHealth, type HealthSeverity } from "../health/monitor.js";
import { QUEUES } from "../worker/queues.js";

const DAY_MS = 86_400_000;
const CMS_HEALTH_TIMEOUT_MS = 10_000;

const HealthQuery = z.object({
  /** Live GSC mode: exercise the token refresh now so a revoked grant shows up immediately. */
  probeToken: queryBool.optional(),
});
const AlertsQuery = HealthQuery.extend({ severity: z.enum(["critical", "warning", "info"]).optional() });

/* ------------------------------------------------------------------ */
/* Cron: next occurrence (5-field, UTC, standard dom/dow OR semantics)  */
/* ------------------------------------------------------------------ */

function cronSet(field: string, min: number, max: number): Set<number> | null {
  if (field === "*") return null;
  const out = new Set<number>();
  for (const item of field.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (!m) return new Set();
    const lo = m[1] === "*" ? min : Number(m[2]);
    const hi = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : lo;
    const step = m[4] !== undefined ? Math.max(1, Number(m[4])) : 1;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Next UTC minute matching `expr` strictly after `from` (null if none within ~1 year or the expression is invalid). */
export function nextCronRun(expr: string, from: Date): Date | null {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, dom, mon, dow] = [cronSet(f[0]!, 0, 59), cronSet(f[1]!, 0, 23), cronSet(f[2]!, 1, 31), cronSet(f[3]!, 1, 12), cronSet(f[4]!, 0, 7)];
  if (dow?.has(7)) dow.add(0);
  const t = new Date(from.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const dayOk =
      dom && dow ? dom.has(t.getUTCDate()) || dow.has(t.getUTCDay()) : (dom?.has(t.getUTCDate()) ?? true) && (dow?.has(t.getUTCDay()) ?? true);
    if ((mon?.has(t.getUTCMonth() + 1) ?? true) && dayOk && (ho?.has(t.getUTCHours()) ?? true) && (mi?.has(t.getUTCMinutes()) ?? true)) {
      return t;
    }
    t.setUTCMinutes(t.getUTCMinutes() + 1);
  }
  return null;
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function opsRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  const health = (ws: string, probeToken: boolean | undefined) => {
    const engine = runningEngine(deps);
    return computeHealth(db, ws, {
      ...(engine ? { deadLetters: () => engine.deadLetterSummary(ws) } : {}),
      ...(probeToken ? { probeToken } : {}),
    });
  };

  app.get("/workspaces/:ws/health", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { probeToken } = parseQuery(c, HealthQuery);
    const report = await health(ws, probeToken);
    const engine = runningEngine(deps);
    return c.json({
      ...report,
      worker: { available: engine !== null, deadLettersChecked: engine !== null },
    });
  });

  app.get("/workspaces/:ws/alerts", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { probeToken, severity } = parseQuery(c, AlertsQuery);
    const report = await health(ws, probeToken);
    const counts: Record<HealthSeverity, number> = { critical: 0, warning: 0, info: 0 };
    for (const a of report.alerts) counts[a.severity]++;
    return c.json({
      workspaceId: ws,
      status: report.status,
      checkedAt: report.checkedAt,
      counts,
      alerts: severity ? report.alerts.filter((a) => a.severity === severity) : report.alerts,
      errors: report.errors,
    });
  });

  app.get("/workspaces/:ws/reliability", async (c) => {
    const { ws } = parseParams(c, WsParams);
    await requireWorkspace(db, ws);
    const engine = runningEngine(deps);
    const since = new Date(Date.now() - 7 * DAY_MS);
    const [engineStatus, deadLetterSummary, failedRuns, failedSteps, [stepStats], byState] = await Promise.all([
      engine ? engine.status(ws) : Promise.resolve(null),
      engine ? engine.deadLetterSummary(ws) : Promise.resolve(null),
      db
        .select({
          id: refreshRuns.id,
          trigger: refreshRuns.trigger,
          error: refreshRuns.error,
          updatedAt: refreshRuns.updatedAt,
          completedAt: refreshRuns.completedAt,
          pageId: pages.id,
          url: pages.url,
          path: pages.path,
        })
        .from(refreshRuns)
        .innerJoin(pages, eq(pages.id, refreshRuns.pageId))
        .where(and(eq(refreshRuns.workspaceId, ws), eq(refreshRuns.state, "failed")))
        .orderBy(desc(refreshRuns.updatedAt))
        .limit(20),
      db
        .select({
          id: runSteps.id,
          runId: runSteps.refreshRunId,
          step: runSteps.step,
          attempt: runSteps.attempt,
          error: runSteps.error,
          startedAt: runSteps.startedAt,
          finishedAt: runSteps.finishedAt,
          durationMs: runSteps.durationMs,
          runState: refreshRuns.state,
        })
        .from(runSteps)
        .innerJoin(refreshRuns, eq(refreshRuns.id, runSteps.refreshRunId))
        .where(and(eq(refreshRuns.workspaceId, ws), eq(runSteps.status, "failed")))
        .orderBy(desc(runSteps.startedAt))
        .limit(30),
      db
        .select({
          attempts: sql<number>`count(*)::int`,
          failed: sql<number>`count(*) filter (where ${runSteps.status} = 'failed')::int`,
          retried: sql<number>`count(*) filter (where ${runSteps.attempt} > 1)::int`,
          retriedSucceeded: sql<number>`count(*) filter (where ${runSteps.attempt} > 1 and ${runSteps.status} = 'succeeded')::int`,
          running: sql<number>`count(*) filter (where ${runSteps.status} = 'running')::int`,
        })
        .from(runSteps)
        .innerJoin(refreshRuns, eq(refreshRuns.id, runSteps.refreshRunId))
        .where(and(eq(refreshRuns.workspaceId, ws), gte(runSteps.startedAt, since))),
      db
        .select({ state: refreshRuns.state, n: sql<number>`count(*)::int` })
        .from(refreshRuns)
        .where(eq(refreshRuns.workspaceId, ws))
        .groupBy(refreshRuns.state),
    ]);
    return c.json({
      workspaceId: ws,
      checkedAt: new Date().toISOString(),
      worker: engineStatus
        ? { available: true, started: engineStatus.started, workersRunning: engineStatus.workersRunning, schema: engineStatus.schema }
        : { available: false, note: "no workflow engine in this API process: queue counts and dead letters unavailable" },
      queues: engineStatus?.queues ?? null,
      schedules: engineStatus?.schedules ?? null,
      deadLetters: engineStatus?.deadLetters ?? null,
      deadLetterSummary,
      runs: { byState: Object.fromEntries(byState.map((r) => [r.state, r.n])) },
      steps7d: stepStats ?? { attempts: 0, failed: 0, retried: 0, retriedSucceeded: 0, running: 0 },
      recentFailedRuns: failedRuns.map((r) => ({ ...r, updatedAt: iso(r.updatedAt), completedAt: iso(r.completedAt) })),
      recentFailedSteps: failedSteps.map((s) => ({ ...s, startedAt: iso(s.startedAt), finishedAt: iso(s.finishedAt) })),
    });
  });

  app.get("/workspaces/:ws/schedule", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const workspace = await requireWorkspace(db, ws);
    const engine = runningEngine(deps);
    const now = new Date();
    const [status, recent] = await Promise.all([
      engine ? engine.status(ws) : Promise.resolve(null),
      db
        .select({ id: refreshRuns.id, state: refreshRuns.state, createdAt: refreshRuns.createdAt, pageId: pages.id, path: pages.path })
        .from(refreshRuns)
        .innerJoin(pages, eq(pages.id, refreshRuns.pageId))
        .where(and(eq(refreshRuns.workspaceId, ws), eq(refreshRuns.trigger, "schedule")))
        .orderBy(desc(refreshRuns.createdAt))
        .limit(10),
    ]);
    const weekly = status?.schedules.find((s) => s.queue === QUEUES.weekly && s.key === ws) ?? null;
    const gscSync = status?.schedules.find((s) => s.queue === QUEUES.gscSync && s.key === ws) ?? null;
    const wantGscSync = !workspace.archivedAt && workspace.gscAutoSync && workspace.gscMode === "live_oauth" && !!workspace.gscRefreshTokenEnc && !!workspace.gscPropertyUrl;
    return c.json({
      workspaceId: ws,
      timezone: "UTC",
      enabled: workspace.scheduleEnabled,
      cron: workspace.scheduleCron,
      maxRuns: workspace.scheduleMaxRuns,
      nextRunAt: workspace.scheduleEnabled ? iso(nextCronRun(workspace.scheduleCron, now)) : null,
      gscSync: { enabled: wantGscSync, cron: gscSync?.cron ?? null, nextRunAt: gscSync ? iso(nextCronRun(gscSync.cron, now)) : null },
      engine: status
        ? {
            available: true,
            weekly,
            gscSync,
            // pg-boss state matches the workspace settings (else PATCH settings / an engine restart reconciles it).
            inSync:
              (workspace.scheduleEnabled ? weekly?.cron === workspace.scheduleCron : weekly === null) &&
              (wantGscSync ? gscSync !== null : gscSync === null),
          }
        : { available: false, weekly: null, gscSync: null, inSync: null },
      recentScheduledRuns: recent.map((r) => ({ ...r, createdAt: iso(r.createdAt) })),
    });
  });

  app.get("/workspaces/:ws/cms/health", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const workspace = await requireWorkspace(db, ws);
    const adapters: CmsHealth[] = await Promise.all(
      CMS_ADAPTER_TYPES.map(async (type): Promise<CmsHealth> => {
        try {
          return await withTimeout(createCmsAdapter(db, workspace, type).healthCheck(), CMS_HEALTH_TIMEOUT_MS, `${type} health check`);
        } catch (err) {
          return { adapterType: type, mode: "unknown", ok: false, details: {}, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    const active = adapters.find((a) => a.adapterType === workspace.cmsAdapter) ?? null;
    return c.json({ workspaceId: ws, activeAdapter: workspace.cmsAdapter, ok: active?.ok ?? false, adapters, queueAvailable: !!runningEngine(deps) });
  });

  return app;
}
