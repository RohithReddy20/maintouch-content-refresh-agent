import { Hono } from "hono";
import { z } from "zod";
import type { AppDeps } from "../api/deps.js";
import { COST_GROUPS, getCosts } from "../api/queries/costs.js";
import { getAeo, getCooldowns, getPriorities } from "../api/queries/signals.js";
import { parseParams, parseQuery, queryBool, uuid, WsParams } from "../api/validate.js";

const CostsQuery = z.object({
  groupBy: z.enum(COST_GROUPS).default("purpose"),
  since: z
    .union([z.iso.datetime({ offset: true }), z.iso.date()])
    .transform((s) => new Date(s))
    .optional(),
});

const AeoQuery = z.object({ batchId: uuid.optional() });

const PrioritiesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(5),
  batchId: uuid.optional(),
  /** Bypass the fingerprint-guarded memo. */
  fresh: queryBool.optional(),
});

/** AEO visibility, dry-run priorities, cost ledger and cooldowns (all read-only). */
export function signalRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get("/workspaces/:ws/aeo", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getAeo(db, ws, parseQuery(c, AeoQuery)));
  });

  app.get("/workspaces/:ws/priorities", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getPriorities(db, ws, parseQuery(c, PrioritiesQuery)));
  });

  app.get("/workspaces/:ws/costs", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getCosts(db, ws, parseQuery(c, CostsQuery)));
  });

  app.get("/workspaces/:ws/cooldowns", async (c) => c.json(await getCooldowns(db, parseParams(c, WsParams).ws)));

  return app;
}
