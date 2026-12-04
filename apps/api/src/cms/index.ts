/**
 * CMS adapter factory + public surface of src/cms.
 */
import type { CmsAdapterType } from "../db/schema.js";
import type { WorkspaceRow } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { GitHubPrAdapter } from "./github.js";
import { CmsPermanentError, type CmsAdapter, type CmsAdapterOptions } from "./types.js";
import { WebhookCmsAdapter } from "./webhook.js";

export function createCmsAdapter(db: DbExecutor, workspace: WorkspaceRow, type: CmsAdapterType, opts: CmsAdapterOptions = {}): CmsAdapter {
  switch (type) {
    case "github_pr":
      return new GitHubPrAdapter(db, workspace, opts.github);
    case "webhook":
      return new WebhookCmsAdapter(db, workspace, opts.webhook);
    default: {
      const unknown: never = type;
      throw new CmsPermanentError(`unknown CMS adapter type: ${String(unknown)}`);
    }
  }
}

export * from "./types.js";
export { GitHubPrAdapter, DEFAULT_MIRROR_ROOT, mirrorPaths, type MirrorPaths } from "./github.js";
export {
  WebhookCmsAdapter,
  signWebhook,
  verifyWebhookSignature,
  getWebhookSecret,
  defaultWebhookUrl,
  WEBHOOK_HEADERS,
  type WebhookPayload,
  type WebhookEvent,
} from "./webhook.js";
export {
  handleWebhookDelivery,
  listWebhookDeliveries,
  listReceiverDocuments,
  getReceiverDocument,
  WEBHOOK_TIMESTAMP_TOLERANCE_S,
  type WebhookDeliveryInput,
  type WebhookReceiverResponse,
  type WebhookDeliveryRow,
  type ReceiverDocument,
} from "./webhook-receiver.js";
export { contentPathFor, renderContentFile, stripFrontMatter, refreshBranchName } from "./document.js";
