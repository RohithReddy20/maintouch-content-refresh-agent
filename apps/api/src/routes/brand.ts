import { Hono } from "hono";
import { z } from "zod";
import { FACT_CATEGORIES } from "@maintouch/shared";
import type { AppDeps } from "../api/deps.js";
import { getBannedClaims, getBrand, getLocked, listBrandVersions, listRules, searchFacts } from "../api/queries/brand.js";
import { pagination, parseParams, parseQuery, WsParams } from "../api/validate.js";

const FactsQuery = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  category: z.enum(FACT_CATEGORIES).optional(),
  ...pagination(50, 200),
});

const RulesQuery = z.object({
  status: z.enum(["pending", "accepted", "dismissed"]).optional(),
  ...pagination(100, 500),
});

/** Brand Context & Rules reads. WAVE-2: POST /rules/:ruleId/accept|dismiss mount here. */
export function brandRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get("/workspaces/:ws/brand", async (c) => c.json(await getBrand(db, parseParams(c, WsParams).ws)));

  app.get("/workspaces/:ws/brand/versions", async (c) => c.json(await listBrandVersions(db, parseParams(c, WsParams).ws)));

  app.get("/workspaces/:ws/brand/facts", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await searchFacts(db, ws, parseQuery(c, FactsQuery)));
  });

  app.get("/workspaces/:ws/brand/locked", async (c) => c.json(await getLocked(db, parseParams(c, WsParams).ws)));

  app.get("/workspaces/:ws/brand/banned-claims", async (c) => c.json(await getBannedClaims(db, parseParams(c, WsParams).ws)));

  app.get("/workspaces/:ws/rules", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listRules(db, ws, parseQuery(c, RulesQuery)));
  });

  return app;
}
