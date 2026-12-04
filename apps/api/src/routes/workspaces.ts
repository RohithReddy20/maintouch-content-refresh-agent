import { Hono } from "hono";
import { z } from "zod";
import { PAGE_TYPES } from "@maintouch/shared";
import type { AppDeps } from "../api/deps.js";
import { getPageDetail, listPages } from "../api/queries/pages.js";
import { getWorkspaceDetail, listWorkspaces } from "../api/queries/workspaces.js";
import { pagination, parseParams, parseQuery, queryBool, uuid, WsParams } from "../api/validate.js";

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
