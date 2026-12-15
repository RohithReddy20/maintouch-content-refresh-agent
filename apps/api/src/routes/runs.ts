import { Hono } from "hono";
import { z } from "zod";
import { RUN_STATES } from "@maintouch/shared";
import type { AppDeps } from "../api/deps.js";
import { getRunDetail, getRunPublications, getRunSteps, listRuns } from "../api/queries/runs.js";
import { csvEnum, pagination, parseParams, parseQuery, RunParams, uuid, WsParams } from "../api/validate.js";

const RunsQuery = z.object({
  ids: z.string().max(8000).transform((value) => value.split(",").map((id) => id.trim()))
    .pipe(z.array(uuid).min(1).max(200)).optional(),
  state: csvEnum(RUN_STATES).optional(),
  trigger: z.enum(["m1_eval", "manual", "schedule"]).optional(),
  pageId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  ...pagination(50, 200),
});

/** Approval Inbox reads. WAVE-2: review / bulk-approve / reject / publish / rollback / preview mount here. */
export function runRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get("/workspaces/:ws/runs", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listRuns(db, ws, parseQuery(c, RunsQuery)));
  });

  app.get("/runs/:runId", async (c) => {
    const { runId } = parseParams(c, RunParams);
    return c.json(await getRunDetail(db, runId));
  });

  app.get("/runs/:runId/steps", async (c) => {
    const { runId } = parseParams(c, RunParams);
    return c.json(await getRunSteps(db, runId));
  });

  app.get("/runs/:runId/publications", async (c) => {
    const { runId } = parseParams(c, RunParams);
    return c.json(await getRunPublications(db, runId));
  });

  return app;
}
