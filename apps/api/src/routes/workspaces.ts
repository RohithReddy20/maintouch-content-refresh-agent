import { getCallLimit, requireCallCapacity } from "../llm/call-limit.js";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { PAGE_TYPES } from "@maintouch/shared";
import { requireEngine, type AppDeps } from "../api/deps.js";
import { ApiError, notFound } from "../api/errors.js";
import { publicUrl, sitemapFor } from "../onboarding/urls.js";
import { workspaces } from "../db/schema.js";
import { createWorkspace } from "../db/workspace.js";
import { importPreview, MAX_SOURCES } from "../onboarding/preview.js";
import { onboardingStatus } from "../onboarding/service.js";
import { getPageDetail, listPages } from "../api/queries/pages.js";
import { getWorkspaceDetail, listWorkspaces } from "../api/queries/workspaces.js";
import { pagination, parseJson, parseParams, parseQuery, queryBool, uuid, WsParams } from "../api/validate.js";

const SitemapUrl = z.string().trim().min(1).max(2000);
const RetrySetup = z.strictObject({ sitemapUrl: SitemapUrl.optional(), sourceIds: z.array(uuid).min(1).max(MAX_SOURCES).optional() });

const NewWorkspace = z.strictObject({
  siteUrl: z.string().trim().min(1).max(2000),
  name: z.string().trim().min(1).max(120).optional(),
  sitemapUrl: SitemapUrl.optional(),
});

function websiteSettings(body: z.infer<typeof NewWorkspace>) {
  const site = publicUrl(body.siteUrl, "siteUrl");
  if (site.search || new URL(body.siteUrl).hash) {
    throw new ApiError(400, "validation_error", "Enter a website or page without a query or fragment.", { field: "siteUrl" });
  }
  return { siteUrl: site.origin, startUrl: site.pathname === "/" ? null : site.href, name: body.name ?? site.hostname, sitemapUrl: sitemapFor(site, body.sitemapUrl) };
}

const PagesQuery = z.object({
  type: z.enum(PAGE_TYPES).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  locked: queryBool.optional(),
  ...pagination(50, 200),
});

export function workspaceRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get("/workspaces", async (c) => c.json(await listWorkspaces(db)));

  app.post("/workspaces", async (c) => {
    const input = websiteSettings(await parseJson(c, NewWorkspace));
    const engine = requireEngine(deps, "set up a website");
    const status = await db.transaction(async (tx) => {
      const { id, created } = await createWorkspace(tx, input);
      if (!created) throw new ApiError(409, "workspace_exists", "This website already has a workspace.", { workspaceId: id });
      const jobId = await engine.enqueueOnboarding(id, tx);
      return { workspaceId: id, status: "queued" as const, pageCount: 0, brandProfileId: null, jobId, error: null };
    });
    return c.json(status, 201);
  });

  app.get("/workspaces/:ws/onboarding", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const schema = deps.engine?.schema ?? process.env.PGBOSS_SCHEMA ?? "pgboss";
    return c.json(await onboardingStatus(db, ws, schema, !deps.engine?.started));
  });

  app.get("/workspaces/:ws/onboarding/preview", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json({ ...await importPreview(db, ws), callLimit: await getCallLimit(db, ws) });
  });

  app.post("/workspaces/:ws/onboarding", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { sitemapUrl, sourceIds } = await parseJson(c, RetrySetup);
    const engine = requireEngine(deps, "set up a website");
    const status = await db.transaction(async (tx) => {
      const [workspace] = await tx.select({ siteUrl: workspaces.siteUrl, sitemapUrl: workspaces.sitemapUrl, lastCrawlAt: workspaces.lastCrawlAt }).from(workspaces)
        .where(eq(workspaces.id, ws)).for("update");
      if (!workspace) throw notFound("workspace", ws);
      const current = await onboardingStatus(tx, ws, engine.schema);
      const sitemap = sitemapUrl ? sitemapFor(new URL(workspace.siteUrl), sitemapUrl) : workspace.sitemapUrl;
      if (!["failed", "pending", "preview"].includes(current.status)) {
        if (sitemap !== workspace.sitemapUrl) throw new ApiError(409, "setup_conflict", "Change the sitemap before extraction or in Website settings after setup.");
        return current;
      }
      if (sourceIds) {
        if (!workspace.lastCrawlAt || sitemapUrl) {
          throw new ApiError(409, "setup_conflict", "Import the sitemap and review its pages first.");
        }
        await requireCallCapacity(tx, ws, sourceIds.length + 1);
        const preview = await importPreview(tx, ws);
        const allowed = new Set(preview.items.filter(p => p.canSource).map(p => p.id));
        if (new Set(sourceIds).size !== sourceIds.length || sourceIds.some(id => !allowed.has(id))) {
          throw new ApiError(400, "validation_error", "Choose distinct, readable pages from the latest import.");
        }
      }
      if (sitemap !== workspace.sitemapUrl) {
        await tx.update(workspaces).set({ sitemapUrl: sitemap, lastCrawlAt: null, updatedAt: new Date() }).where(eq(workspaces.id, ws));
      }
      const jobId = await engine.enqueueOnboarding(ws, tx, sourceIds);
      return { ...current, status: "queued" as const, jobId, error: null };
    });
    return c.json(status, 202);
  });

  app.get("/workspaces/:ws", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getWorkspaceDetail(db, ws));
  });

  app.get("/workspaces/:ws/pages", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listPages(db, ws, parseQuery(c, PagesQuery)));
  });

  app.get("/workspaces/:ws/pages/:pageId", async (c) => {
    const { ws, pageId } = parseParams(c, z.object({ ws: uuid, pageId: uuid }));
    return c.json(await getPageDetail(db, ws, pageId));
  });

  return app;
}
