import { and, eq, sql } from "drizzle-orm";
import { offerReviews, pages } from "../db/schema.js";
import { findOfferCopyContradictions } from "../health/site-findings.js";
import { emitEvent } from "../events/bus.js";
import { ReviewError } from "../feedback/errors.js";
import { Hono } from "hono";
import { z } from "zod";
import { FACT_CATEGORIES } from "@maintouch/shared";
import type { AppDeps } from "../api/deps.js";
import { getBannedClaims, getBrand, getLocked, listBrandVersions, listRules, searchFacts } from "../api/queries/brand.js";
import { changeFact, FactChange } from "../feedback/facts.js";
import { changeLock, LockChange } from "../feedback/locks.js";
import { parseJson, uuid, pagination, parseParams, parseQuery, WsParams } from "../api/validate.js";

const FactsQuery = z.object({
  state: z.enum(["active", "retired"]).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  category: z.enum(FACT_CATEGORIES).optional(),
  ...pagination(50, 200),
});

const OfferReview = z.strictObject({
  pageId: uuid, evidenceHash: z.string().regex(/^[a-f0-9]{64}$/), previousId: uuid.nullable(),
  decision: z.enum(["valid", "expired", "unresolved"]), note: z.string().trim().min(1).max(500),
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

  app.post("/workspaces/:ws/brand/facts", async c => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await changeFact(db, ws, await parseJson(c, FactChange)));
  });

  app.post("/workspaces/:ws/brand/locked", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await changeLock(db, ws, await parseJson(c, LockChange)));
  });

  app.get("/workspaces/:ws/brand/locked", async (c) => c.json(await getLocked(db, parseParams(c, WsParams).ws)));

  app.post("/workspaces/:ws/brand/offers", async c => {
    const { ws } = parseParams(c, WsParams);
    const change = await parseJson(c, OfferReview);
    const saved = await db.transaction(async tx => {
      const [page] = await tx.select({ id: pages.id }).from(pages)
        .where(and(eq(pages.workspaceId, ws), eq(pages.id, change.pageId))).for("update");
      if (!page) throw new ReviewError(404, "Page not found in this website.");
      const finding = await findOfferCopyContradictions(tx, ws);
      const row = finding?.reviews?.find(r => r.pageId === change.pageId);
      if (!row || row.evidenceHash !== change.evidenceHash || (row.latest?.id ?? null) !== change.previousId) {
        throw new ReviewError(409, "The offer, pricing evidence or decision changed. Reload the latest review.");
      }
      const [review] = await tx.insert(offerReviews).values({
        pageId: page.id, evidenceHash: row.evidenceHash, decision: change.decision, note: change.note,
        createdAt: sql`clock_timestamp()`,
      }).returning({ id: offerReviews.id });
      await emitEvent(tx, { type: "offer.reviewed", workspaceId: ws, pageId: page.id });
      return review;
    });
    return c.json(saved, 201);
  });

  app.get("/workspaces/:ws/brand/banned-claims", async (c) => c.json(await getBannedClaims(db, parseParams(c, WsParams).ws)));

  app.get("/workspaces/:ws/rules", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listRules(db, ws, parseQuery(c, RulesQuery)));
  });

  return app;
}
