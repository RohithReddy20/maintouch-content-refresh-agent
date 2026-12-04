/**
 * Built-in loopback webhook receiver (the "headless CMS" the webhook adapter publishes to by default) + its
 * delivery log and current documents. The receiver is B's pure handler: it gets the RAW body string (the HMAC is
 * over the exact bytes) and its status/body are returned verbatim.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AppDeps } from "../api/deps.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { iso } from "../api/serialize.js";
import { parseQuery, uuid } from "../api/validate.js";
import { handleWebhookDelivery, listReceiverDocuments, listWebhookDeliveries } from "../cms/webhook-receiver.js";

const MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

const DeliveriesQuery = z.object({
  workspaceId: uuid.optional(),
  idempotencyKey: z.string().min(1).max(500).optional(),
  direction: z.enum(["inbound", "outbound"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
const DocumentsQuery = z.object({ workspaceId: uuid, path: z.string().min(1).max(2000).optional() });

export function webhookRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.post(
    "/webhook-receiver",
    bodyLimit({
      maxSize: MAX_WEBHOOK_BODY_BYTES,
      onError: (c) => c.json({ ok: false, error: `payload larger than ${MAX_WEBHOOK_BODY_BYTES} bytes` }, 413),
    }),
    async (c) => {
      const rawBody = await c.req.text();
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const res = await handleWebhookDelivery(db, { headers, rawBody, url: c.req.url });
      const status = (res.status >= 200 && res.status <= 599 ? res.status : 500) as ContentfulStatusCode;
      return c.json(res.body as object, status);
    },
  );

  app.get("/webhook-receiver/deliveries", async (c) => {
    const q = parseQuery(c, DeliveriesQuery);
    const rows = await listWebhookDeliveries(db, q);
    return c.json({ items: rows.map((r) => ({ ...r, createdAt: iso(r.createdAt) })), limit: q.limit });
  });

  /** What the receiver "CMS" currently serves per page path (latest non-rolled-back publish). */
  app.get("/webhook-receiver/documents", async (c) => {
    const q = parseQuery(c, DocumentsQuery);
    await requireWorkspace(db, q.workspaceId);
    const docs = await listReceiverDocuments(db, q.workspaceId, q.path);
    return c.json({ workspaceId: q.workspaceId, items: docs.map((d) => ({ ...d, appliedAt: iso(d.appliedAt) })) });
  });

  return app;
}
