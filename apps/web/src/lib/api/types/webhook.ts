/** Loopback webhook receiver shapes (apps/api/src/cms/webhook-receiver.ts, src/routes/webhook.ts). Type-only. */

/** A webhook_deliveries row: one attempt, outbound (sent by the adapter) or inbound (received by the loopback CMS). */
export interface WebhookDelivery {
  id: string;
  workspaceId: string | null;
  cmsPublicationId: string | null;
  direction: "outbound" | "inbound";
  event: "publish" | "rollback";
  idempotencyKey: string;
  url: string;
  attempt: number;
  /** HTTP status of the attempt; null when the request never got a response. */
  statusCode: number | null;
  /** Inbound only: HMAC signature verified. */
  signatureValid: boolean | null;
  /** Inbound only: already applied for this idempotency key (acknowledged, not re-applied). */
  duplicate: boolean;
  payload: unknown;
  responseBody: string | null;
  error: string | null;
  latencyMs: number | null;
  createdAt: string;
}

/** Newest first; no pagination beyond `limit`. */
export interface WebhookDeliveryList {
  items: WebhookDelivery[];
  limit: number;
}

export interface WebhookDeliveryQuery {
  workspaceId: string;
  direction?: "inbound" | "outbound";
  idempotencyKey?: string;
  /** Default 50, max 500. */
  limit?: number;
}

/** What the receiver CMS currently serves for one page path. */
export interface ReceiverDocument {
  path: string;
  url: string;
  markdown: string;
  /** "rollback" = every publish was rolled back; markdown is the restored original. */
  source: "publish" | "rollback";
  idempotencyKey: string;
  runId: string;
  revisionHash: string;
  deliveryId: string;
  appliedAt: string | null;
}

export interface ReceiverDocumentList {
  workspaceId: string;
  /** Sorted by path. */
  items: ReceiverDocument[];
}

export interface ReceiverDocumentQuery {
  workspaceId: string;
  path?: string;
}
