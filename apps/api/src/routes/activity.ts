import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pLimit from "p-limit";
import { z } from "zod";
import { runningEngine, type AppDeps } from "../api/deps.js";
import { parseJson, parseParams, uuid, WsParams } from "../api/validate.js";
import { getWorkspaceDetail } from "../api/queries/workspaces.js";
import { changeActivity, withActiveSite } from "../db/activity.js";
import { proposedRules, refreshRuns } from "../db/schema.js";

const Activity = z.strictObject({ archived: z.boolean(), version: z.number().int().nonnegative(), confirmed: z.literal(true) });

// An activity guard retains one transaction connection while a handler uses the same pool.
// Leave room for handler queries and serialized review writes under concurrent browser requests.
const guarded = pLimit(3);

export function activityRoutes(deps: AppDeps) {
  const api = new Hono();
  const { db } = deps;
  api.post("/workspaces/:ws/activity", async c => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, Activity);
    await changeActivity(db, ws, body, deps.engine?.schema ?? process.env.PGBOSS_SCHEMA ?? "pgboss");
    const engine = runningEngine(deps);
    let schedulePending = !engine;
    if (engine) {
      try { schedulePending = (await engine.syncSchedules()).errors.some(e => e.key === ws); }
      catch { schedulePending = true; }
    }
    return c.json({ workspace: await getWorkspaceDetail(db, ws), schedulePending });
  });

  api.use("/workspaces/:ws/*", async (c, next) => {
    const id = c.req.param("ws");
    if (!uuid.safeParse(id).success || c.req.method === "OPTIONS") return next();
    const check = /\/(?:gsc\/oauth\/authorize|cms\/health)$/.test(c.req.path) || c.req.query("probeToken") !== undefined;
    if (["GET", "HEAD"].includes(c.req.method) && !check) return next();
    await guarded(() => withActiveSite(db, id, next));
  });
  api.use("/runs/:runId/*", async (c, next) => {
    const id = c.req.param("runId");
    if (!uuid.safeParse(id).success || c.req.method === "OPTIONS") return next();
    if (["GET", "HEAD"].includes(c.req.method) && !/\/(?:source-check|preview)$/.test(c.req.path)) return next();
    const [run] = await db.select({ id: refreshRuns.workspaceId }).from(refreshRuns).where(eq(refreshRuns.id, id));
    if (!run) return next();
    await guarded(() => withActiveSite(db, run.id, next));
  });
  api.use("/rules/:ruleId/*", async (c, next) => {
    const id = c.req.param("ruleId");
    if (!uuid.safeParse(id).success || c.req.method !== "POST") return next();
    const [rule] = await db.select({ id: proposedRules.workspaceId }).from(proposedRules).where(eq(proposedRules.id, id));
    if (!rule) return next();
    await guarded(() => withActiveSite(db, rule.id, next));
  });
  return api;
}
