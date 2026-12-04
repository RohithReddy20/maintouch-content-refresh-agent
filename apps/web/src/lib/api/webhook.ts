/** Loopback webhook receiver: delivery log and the documents it currently serves (apps/api/src/routes/webhook.ts). */
import { get } from "./http";
import type { ReceiverDocumentList, ReceiverDocumentQuery, WebhookDeliveryList, WebhookDeliveryQuery } from "./types/webhook";

export type * from "./types/webhook";

/** Both directions unless `direction` is given; newest first. */
export const listWebhookDeliveries = (q: WebhookDeliveryQuery, signal?: AbortSignal) =>
  get<WebhookDeliveryList>(
    "/webhook-receiver/deliveries",
    { workspaceId: q.workspaceId, direction: q.direction, idempotencyKey: q.idempotencyKey, limit: q.limit },
    signal,
  );

export const listReceiverDocuments = (q: ReceiverDocumentQuery, signal?: AbortSignal) =>
  get<ReceiverDocumentList>("/webhook-receiver/documents", { workspaceId: q.workspaceId, path: q.path }, signal);
