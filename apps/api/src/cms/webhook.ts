/**
 * WebhookCmsAdapter (product spec §2.7): HMAC-SHA256 signed JSON publish/rollback deliveries for headless CMSs.
 *
 * Wire format (shared with the loopback receiver in webhook-receiver.ts):
 *   POST <url>  Content-Type: application/json
 *   X-Maintouch-Event: publish | rollback
 *   X-Maintouch-Idempotency-Key: <runId>:<revisionHash>:webhook
 *   X-Maintouch-Timestamp: <unix seconds>
 *   X-Maintouch-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<rawBody>")>
 *   body: { event, idempotencyKey, workspaceId, runId, page, markdown, diff, revisionHash, sentAt }
 *
 * The body is serialized once per logical delivery and re-signed per attempt (fresh timestamp), so retries are
 * byte-identical apart from the timestamp header and the receiver can dedupe on idempotency key + event.
 * Network errors and 5xx are retried (3 attempts, exponential backoff); 4xx is final. Every attempt is logged to
 * webhook_deliveries (direction "outbound").
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gte, isNull, lt } from "drizzle-orm";
import { unifiedDiff } from "@maintouch/shared";
import { cmsPublications, webhookDeliveries, workspaces } from "../db/schema.js";
import { decryptSecret, encryptSecret, randomSecret } from "../lib/crypto.js";
import type { WorkspaceRow } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { contentPathFor } from "./document.js";
import {
  CmsError,
  CmsPermanentError,
  type CmsAdapter,
  type CmsHealth,
  type CmsPage,
  type PreviewResult,
  type PublishRequest,
  type PublishResult,
  type RollbackRequest,
  type RollbackResult,
  type WebhookCmsAdapterOptions,
} from "./types.js";

export const WEBHOOK_HEADERS = {
  event: "x-maintouch-event",
  idempotencyKey: "x-maintouch-idempotency-key",
  timestamp: "x-maintouch-timestamp",
  signature: "x-maintouch-signature",
} as const;

export type WebhookEvent = "publish" | "rollback";

export interface WebhookPayload {
  event: WebhookEvent;
  idempotencyKey: string;
  workspaceId: string;
  runId: string;
  page: CmsPage;
  /** publish: the refreshed document; rollback: the restored (pre-publish) document. */
  markdown: string;
  diff: string;
  revisionHash: string;
  sentAt: string;
}

export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 3;
export const DEFAULT_WEBHOOK_BASE_DELAY_MS = 500;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

/* ------------------------------------------------------------------ */
/* Signing                                                             */
/* ------------------------------------------------------------------ */

/** `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<rawBody>")>` */
export function signWebhook(secret: string, timestamp: number | string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

/** Timing-safe comparison of a received signature header with the expected one. */
export function verifyWebhookSignature(
  secret: string,
  timestamp: number | string,
  rawBody: string,
  signature: string | null | undefined,
): boolean {
  if (!signature) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody), "utf8");
  const given = Buffer.from(signature.trim(), "utf8");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

/* ------------------------------------------------------------------ */
/* Secret management                                                   */
/* ------------------------------------------------------------------ */

/**
 * The workspace's webhook signing secret (decrypted). With `create`, a random secret is generated and stored
 * encrypted on first use; concurrent first uses converge on one secret (conditional UPDATE … WHERE enc IS NULL).
 */
export async function getWebhookSecret(db: DbExecutor, workspaceId: string, opts: { create?: boolean } = {}): Promise<string | null> {
  const read = async () => {
    const [row] = await db.select({ enc: workspaces.webhookSecretEnc }).from(workspaces).where(eq(workspaces.id, workspaceId));
    return row;
  };
  const row = await read();
  if (!row) return null;
  if (row.enc) return decryptSecret(row.enc);
  if (!opts.create) return null;
  const enc = encryptSecret(randomSecret(32));
  await db
    .update(workspaces)
    .set({ webhookSecretEnc: enc, updatedAt: new Date() })
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.webhookSecretEnc)));
  const after = await read();
  return after?.enc ? decryptSecret(after.enc) : null;
}

export function defaultWebhookUrl(workspace: Pick<WorkspaceRow, "webhookUrl">): string {
  if (workspace.webhookUrl) return workspace.webhookUrl;
  const base = process.env.API_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3001}`;
  return `${base.replace(/\/+$/, "")}/api/webhook-receiver`;
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const truncate = (s: string, max = 4000) => (s.length > max ? `${s.slice(0, max)}…` : s);

export interface DeliveryOutcome {
  ackId: string;
  deliveryId: string;
  attempts: number;
  statusCode: number;
  response: unknown;
  reused: boolean;
}

export class WebhookCmsAdapter implements CmsAdapter {
  readonly type = "webhook" as const;
  readonly mode = "signed_webhook";
  readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly db: DbExecutor,
    private readonly workspace: WorkspaceRow,
    opts: WebhookCmsAdapterOptions = {},
  ) {
    this.url = opts.url ?? defaultWebhookUrl(workspace);
    this.fetchImpl = opts.fetch ?? fetch;
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS);
    this.baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_WEBHOOK_BASE_DELAY_MS);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  }

  async preview(req: PublishRequest): Promise<PreviewResult> {
    return { adapterType: "webhook", mode: this.mode, target: this.url, diff: req.diff, after: req.after };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const payload: WebhookPayload = {
      event: "publish",
      idempotencyKey: req.idempotencyKey,
      workspaceId: req.workspaceId,
      runId: req.runId,
      page: req.page,
      markdown: req.after,
      diff: req.diff,
      revisionHash: req.revisionHash,
      sentAt: new Date().toISOString(),
    };
    const out = await this.deliver(payload);
    return {
      adapterType: "webhook",
      mode: this.mode,
      externalRef: out.ackId,
      details: { deliveryId: out.deliveryId, url: this.url, attempts: out.attempts, statusCode: out.statusCode, reused: out.reused, response: out.response },
    };
  }

  async rollback(req: RollbackRequest): Promise<RollbackResult> {
    const details = (req.publication.payload as { revisionHash?: unknown } | null) ?? null;
    const revision = typeof details?.revisionHash === "string" ? details.revisionHash : (req.idempotencyKey.split(":")[1] ?? "");
    const payload: WebhookPayload = {
      event: "rollback",
      idempotencyKey: req.idempotencyKey,
      workspaceId: req.workspaceId,
      runId: req.runId,
      page: req.page,
      markdown: req.before,
      diff: unifiedDiff(req.after, req.before, contentPathFor(req.page.path)),
      revisionHash: revision,
      sentAt: new Date().toISOString(),
    };
    const out = await this.deliver(payload);
    return {
      rollbackRef: out.ackId,
      details: { deliveryId: out.deliveryId, url: this.url, attempts: out.attempts, statusCode: out.statusCode, reused: out.reused, response: out.response },
    };
  }

  /**
   * Sends one logical delivery. Sender-side idempotency: an earlier 2xx outbound delivery for the same key + event
   * is returned without re-sending (the receiver also dedupes, for deliveries whose ack was lost in transit).
   */
  async deliver(payload: WebhookPayload): Promise<DeliveryOutcome> {
    // A lost acknowledgement or rollback cannot be redirected by editing settings.
    const [prior] = await this.db.select({ url: webhookDeliveries.url }).from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.direction, "outbound"), eq(webhookDeliveries.workspaceId, payload.workspaceId),
        eq(webhookDeliveries.idempotencyKey, payload.idempotencyKey)))
      .orderBy(desc(webhookDeliveries.createdAt)).limit(1);
    if (prior && prior.url !== this.url) throw new CmsPermanentError("Restore the original webhook destination before retrying this delivery.");
    const [priorOk] = await this.db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.direction, "outbound"),
          eq(webhookDeliveries.workspaceId, payload.workspaceId), eq(webhookDeliveries.url, this.url),
          eq(webhookDeliveries.idempotencyKey, payload.idempotencyKey),
          eq(webhookDeliveries.event, payload.event),
          gte(webhookDeliveries.statusCode, 200),
          lt(webhookDeliveries.statusCode, 300),
        ),
      )
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(1);
    if (priorOk) {
      const response = parseJson(priorOk.responseBody ?? "");
      return {
        ackId: ackIdOf(response) ?? priorOk.id,
        deliveryId: priorOk.id,
        attempts: priorOk.attempt,
        statusCode: priorOk.statusCode!,
        response,
        reused: true,
      };
    }

    const secret = await getWebhookSecret(this.db, payload.workspaceId, { create: true });
    if (!secret) throw new CmsPermanentError(`workspace ${payload.workspaceId} not found (cannot sign webhook)`);
    const [publication] = await this.db
      .select({ id: cmsPublications.id })
      .from(cmsPublications)
      .where(eq(cmsPublications.idempotencyKey, payload.idempotencyKey));
    const rawBody = JSON.stringify(payload);
    let lastError = "";

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000);
      const started = Date.now();
      let statusCode: number | null = null;
      let responseText = "";
      let error: string | null = null;
      try {
        const res = await this.fetchImpl(this.url, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "maintouch-webhook/1",
            "X-Maintouch-Event": payload.event,
            "X-Maintouch-Idempotency-Key": payload.idempotencyKey,
            "X-Maintouch-Timestamp": String(timestamp),
            "X-Maintouch-Signature": signWebhook(secret, timestamp, rawBody),
          },
          body: rawBody,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        statusCode = res.status;
        responseText = await res.text();
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      const [row] = await this.db
        .insert(webhookDeliveries)
        .values({
          workspaceId: payload.workspaceId,
          cmsPublicationId: publication?.id ?? null,
          direction: "outbound",
          event: payload.event,
          idempotencyKey: payload.idempotencyKey,
          url: this.url,
          attempt,
          statusCode,
          signatureValid: null,
          duplicate: false,
          payload,
          responseBody: responseText ? truncate(responseText) : null,
          error,
          latencyMs: Date.now() - started,
        })
        .returning({ id: webhookDeliveries.id });

      if (statusCode !== null && statusCode >= 200 && statusCode < 300) {
        const response = parseJson(responseText);
        return { ackId: ackIdOf(response) ?? row!.id, deliveryId: row!.id, attempts: attempt, statusCode, response, reused: false };
      }
      lastError = `${error ?? "unknown error"}${responseText ? `: ${truncate(responseText, 300)}` : ""}`;
      if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
        throw new CmsPermanentError(`webhook ${payload.event} to ${this.url} rejected (attempt ${attempt}): ${lastError}`, {
          statusCode,
          attempts: attempt,
        });
      }
      if (attempt < this.maxAttempts) await sleep(this.baseDelayMs * 2 ** (attempt - 1));
    }
    throw new CmsError(`webhook ${payload.event} to ${this.url} failed after ${this.maxAttempts} attempt(s): ${lastError}`, {
      attempts: this.maxAttempts,
    });
  }

  async healthCheck(): Promise<CmsHealth> {
    const details: Record<string, unknown> = { url: this.url, loopback: !this.workspace.webhookUrl };
    try {
      new URL(this.url);
    } catch {
      return { adapterType: "webhook", mode: this.mode, ok: false, details, error: `invalid webhook URL: ${this.url}` };
    }
    const [ws] = await this.db
      .select({ enc: workspaces.webhookSecretEnc })
      .from(workspaces)
      .where(eq(workspaces.id, this.workspace.id));
    details.secretConfigured = Boolean(ws?.enc);
    const [last] = await this.db
      .select({ statusCode: webhookDeliveries.statusCode, error: webhookDeliveries.error, at: webhookDeliveries.createdAt, event: webhookDeliveries.event })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.workspaceId, this.workspace.id), eq(webhookDeliveries.direction, "outbound")))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(1);
    details.lastDelivery = last ? { ...last, at: last.at.toISOString() } : null;
    const lastFailed = last ? last.statusCode === null || last.statusCode >= 300 : false;
    return {
      adapterType: "webhook",
      mode: this.mode,
      ok: !lastFailed,
      details,
      ...(lastFailed ? { error: `last delivery failed: ${last?.error ?? `HTTP ${last?.statusCode}`}` } : {}),
    };
  }
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

function ackIdOf(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const r = response as Record<string, unknown>;
  for (const k of ["ackId", "deliveryId", "id"]) {
    if (typeof r[k] === "string" && r[k]) return r[k] as string;
  }
  return null;
}
