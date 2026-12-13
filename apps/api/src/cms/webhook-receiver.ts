/**
 * Built-in loopback webhook receiver ("a headless CMS" for local end-to-end verification, spec §2.7).
 *
 * Pure handler — the HTTP route (owned by the API layer) passes headers + the RAW body string. The receiver:
 *   - 400 on malformed JSON / payload, or headers that disagree with the body;
 *   - 401 on a missing/stale timestamp (±300 s), unknown workspace, or a bad signature (timing-safe compare);
 *   - dedupes on idempotency key + event: a redelivery is acknowledged 200 `{ ok: true, duplicate: true }` with the
 *     ORIGINAL ackId and is not re-applied;
 *   - logs every request it can attribute as an `inbound` webhook_deliveries row.
 * The receiver's "CMS state" is derived from its own applied inbound rows (getReceiverDocument): the current
 * document of a page is its latest publish that has not been rolled back.
 */
import { randomUUID } from "node:crypto";
import { archivedWebsite, requireActive } from "../db/activity.js";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "@maintouch/shared";
import { cmsPublications, webhookDeliveries, workspaces } from "../db/schema.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { getWebhookSecret, verifyWebhookSignature, WEBHOOK_HEADERS, type WebhookEvent, type WebhookPayload } from "./webhook.js";

export const WEBHOOK_TIMESTAMP_TOLERANCE_S = 300;

export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;

export interface WebhookDeliveryInput {
  headers: Record<string, string | undefined>;
  rawBody: string;
  /** Request URL as received (logged). */
  url: string;
}

export interface WebhookReceiverResponse {
  status: number;
  body: unknown;
}

const PayloadSchema = z.object({
  event: z.enum(["publish", "rollback"]),
  idempotencyKey: z.string().min(1).max(500),
  workspaceId: z.string().uuid(),
  runId: z.string().min(1),
  page: z.object({
    pageId: z.string().min(1),
    url: z.string().min(1),
    path: z.string().min(1),
    title: z.string(),
    h1: z.string(),
  }),
  markdown: z.string(),
  diff: z.string(),
  revisionHash: z.string(),
  sentAt: z.string(),
});

const isEvent = (v: string | undefined): v is WebhookEvent => v === "publish" || v === "rollback";

function lowerHeaders(h: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

const appliedFilter = () =>
  and(
    eq(webhookDeliveries.direction, "inbound"),
    eq(webhookDeliveries.duplicate, false),
    eq(webhookDeliveries.signatureValid, true),
    eq(webhookDeliveries.statusCode, 200),
  );

export async function handleWebhookDelivery(
  db: DbExecutor,
  input: WebhookDeliveryInput,
  opts: { now?: Date } = {},
): Promise<WebhookReceiverResponse> {
  const started = Date.now();
  const headers = lowerHeaders(input.headers);
  const eventHeader = headers[WEBHOOK_HEADERS.event];
  const keyHeader = headers[WEBHOOK_HEADERS.idempotencyKey];
  const tsHeader = headers[WEBHOOK_HEADERS.timestamp];
  const sigHeader = headers[WEBHOOK_HEADERS.signature];

  /** Reject; logged only when the request can be attributed to an event + idempotency key. */
  const reject = async (
    status: number,
    error: string,
    f: Partial<InboundLogFields> = {},
  ): Promise<WebhookReceiverResponse> => {
    const body = { ok: false, error };
    const event = f.event ?? (isEvent(eventHeader) ? eventHeader : undefined);
    const idempotencyKey = (f.idempotencyKey ?? keyHeader)?.slice(0, 500);
    if (event && idempotencyKey) {
      await logIn(db, input, started, status, body, {
        workspaceId: f.workspaceId ?? null,
        event,
        idempotencyKey,
        payload: f.payload ?? { raw: input.rawBody.slice(0, 2000) },
        signatureValid: f.signatureValid ?? null,
        error,
      });
    }
    return { status, body };
  };

  let json: unknown;
  try {
    json = JSON.parse(input.rawBody);
  } catch {
    return reject(400, "malformed JSON body");
  }
  const parsed = PayloadSchema.safeParse(json);
  if (!parsed.success) {
    return reject(400, `invalid payload: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  const payload: WebhookPayload = parsed.data;
  const [ws] = await db.select({ id: workspaces.id, archivedAt: workspaces.archivedAt }).from(workspaces).where(eq(workspaces.id, payload.workspaceId));
  if (ws?.archivedAt) throw archivedWebsite();
  const workspaceId = ws?.id ?? null;
  const base = { workspaceId, event: payload.event, idempotencyKey: payload.idempotencyKey, payload };
  if (eventHeader !== payload.event || keyHeader !== payload.idempotencyKey) {
    return reject(400, "X-Maintouch-Event / X-Maintouch-Idempotency-Key headers do not match the body", base);
  }
  if (!workspaceId) return reject(401, "unknown workspace", { ...base, signatureValid: false });
  const secret = await getWebhookSecret(db, workspaceId);
  if (!secret) return reject(401, "workspace has no webhook secret", { ...base, signatureValid: false });

  const ts = tsHeader !== undefined && /^\d{1,12}$/.test(tsHeader.trim()) ? Number(tsHeader.trim()) : null;
  const signatureValid = ts !== null && verifyWebhookSignature(secret, ts, input.rawBody, sigHeader);
  if (ts === null) return reject(401, "missing or invalid X-Maintouch-Timestamp", { ...base, signatureValid });
  const nowS = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowS - ts) > WEBHOOK_TIMESTAMP_TOLERANCE_S) {
    return reject(401, `timestamp outside the ±${WEBHOOK_TIMESTAMP_TOLERANCE_S}s window`, { ...base, signatureValid });
  }
  if (!signatureValid) return reject(401, "invalid signature", { ...base, signatureValid: false });

  // Dedupe + apply atomically per (idempotency key, event).
  return db.transaction(async (tx) => {
    await requireActive(tx, workspaceId);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`maintouch:webhook:${payload.idempotencyKey}:${payload.event}`}))`);
    const [original] = await tx
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          appliedFilter(),
          eq(webhookDeliveries.idempotencyKey, payload.idempotencyKey),
          eq(webhookDeliveries.event, payload.event),
        ),
      )
      .orderBy(asc(webhookDeliveries.createdAt))
      .limit(1);
    if (original) {
      const body = { ok: true, duplicate: true, ackId: original.id, event: payload.event };
      await logIn(tx, input, started, 200, body, { ...base, signatureValid: true, duplicate: true });
      return { status: 200, body };
    }
    if (payload.event === "rollback") {
      const [published] = await tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(and(appliedFilter(), eq(webhookDeliveries.idempotencyKey, payload.idempotencyKey), eq(webhookDeliveries.event, "publish")))
        .limit(1);
      if (!published) {
        const body = { ok: false, error: "no applied publish for this idempotency key" };
        await logIn(tx, input, started, 409, body, { ...base, signatureValid: true, error: body.error });
        return { status: 409, body };
      }
    }
    const ackId = randomUUID();
    const body = {
      ok: true,
      duplicate: false,
      ackId,
      event: payload.event,
      path: payload.page.path,
      documentSha256: sha256Hex(payload.markdown),
    };
    await logIn(tx, input, started, 200, body, { ...base, signatureValid: true, id: ackId });
    return { status: 200, body };
  });
}

interface InboundLogFields {
  workspaceId: string | null;
  event: WebhookEvent;
  idempotencyKey: string;
  payload: unknown;
  signatureValid: boolean | null;
  duplicate?: boolean;
  error?: string | null;
  /** Explicit row id (the ackId of an applied delivery). */
  id?: string;
}

async function logIn(
  db: DbExecutor,
  input: WebhookDeliveryInput,
  started: number,
  status: number,
  body: unknown,
  f: InboundLogFields,
): Promise<void> {
  const [pub] = await db.select({ id: cmsPublications.id }).from(cmsPublications).where(eq(cmsPublications.idempotencyKey, f.idempotencyKey));
  await db.insert(webhookDeliveries).values({
    ...(f.id ? { id: f.id } : {}),
    workspaceId: f.workspaceId,
    cmsPublicationId: pub?.id ?? null,
    direction: "inbound",
    event: f.event,
    idempotencyKey: f.idempotencyKey,
    url: input.url,
    attempt: 1,
    statusCode: status,
    signatureValid: f.signatureValid,
    duplicate: f.duplicate ?? false,
    payload: f.payload,
    responseBody: JSON.stringify(body),
    error: f.error ?? null,
    latencyMs: Date.now() - started,
  });
}

/* ------------------------------------------------------------------ */
/* Delivery log + receiver state                                       */
/* ------------------------------------------------------------------ */

export async function listWebhookDeliveries(
  db: DbExecutor,
  filter: { workspaceId?: string; idempotencyKey?: string; direction?: "inbound" | "outbound"; limit?: number } = {},
): Promise<WebhookDeliveryRow[]> {
  const conds: SQL[] = [];
  if (filter.workspaceId) conds.push(eq(webhookDeliveries.workspaceId, filter.workspaceId));
  if (filter.idempotencyKey) conds.push(eq(webhookDeliveries.idempotencyKey, filter.idempotencyKey));
  if (filter.direction) conds.push(eq(webhookDeliveries.direction, filter.direction));
  const limit = Math.min(500, Math.max(1, Math.trunc(filter.limit ?? 50)));
  return db
    .select()
    .from(webhookDeliveries)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.attempt))
    .limit(limit);
}

export interface ReceiverDocument {
  path: string;
  url: string;
  markdown: string;
  /** "publish" = a live refresh; "rollback" = every publish was rolled back, markdown is the restored original. */
  source: "publish" | "rollback";
  idempotencyKey: string;
  runId: string;
  revisionHash: string;
  deliveryId: string;
  appliedAt: Date;
}

/** Current document per page path as the receiver CMS sees it (latest non-rolled-back publish). */
export async function listReceiverDocuments(db: DbExecutor, workspaceId: string, pagePath?: string): Promise<ReceiverDocument[]> {
  const rows = await db
    .select({ id: webhookDeliveries.id, event: webhookDeliveries.event, key: webhookDeliveries.idempotencyKey, payload: webhookDeliveries.payload, at: webhookDeliveries.createdAt })
    .from(webhookDeliveries)
    .where(
      and(
        appliedFilter(),
        eq(webhookDeliveries.workspaceId, workspaceId),
        ...(pagePath !== undefined ? [sql`${webhookDeliveries.payload}->'page'->>'path' = ${pagePath}`] : []),
      ),
    )
    .orderBy(asc(webhookDeliveries.createdAt));
  const rolledBack = new Set(rows.filter((r) => r.event === "rollback").map((r) => r.key));
  const byPath = new Map<string, ReceiverDocument>();
  const fallback = new Map<string, ReceiverDocument>();
  for (const r of rows) {
    const p = PayloadSchema.safeParse(r.payload);
    if (!p.success) continue;
    const doc: ReceiverDocument = {
      path: p.data.page.path,
      url: p.data.page.url,
      markdown: p.data.markdown,
      source: r.event,
      idempotencyKey: r.key,
      runId: p.data.runId,
      revisionHash: p.data.revisionHash,
      deliveryId: r.id,
      appliedAt: r.at,
    };
    if (r.event === "publish" && !rolledBack.has(r.key)) byPath.set(doc.path, doc);
    else if (r.event === "rollback") fallback.set(doc.path, doc);
  }
  for (const [p, doc] of fallback) if (!byPath.has(p)) byPath.set(p, doc);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export async function getReceiverDocument(db: DbExecutor, workspaceId: string, pagePath: string): Promise<ReceiverDocument | null> {
  return (await listReceiverDocuments(db, workspaceId, pagePath))[0] ?? null;
}
