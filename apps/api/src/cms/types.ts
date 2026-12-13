/**
 * Pluggable CMS adapter contract (product spec §2.7). Adapters receive fully rendered documents (`before` / `after`)
 * plus the hunks and unified diff; they never re-derive content themselves, so every adapter publishes exactly the
 * same bytes the reviewer previewed.
 */
import type { RefreshHunk } from "@maintouch/shared";
import type { CmsAdapterType } from "../db/schema.js";
import { NonRetryableError } from "../refresh/state-machine.js";

export type { CmsAdapterType };

export interface CmsPage {
  pageId: string;
  url: string;
  path: string;
  title: string;
  h1: string;
}

export interface PublishRequest {
  workspaceId: string;
  runId: string;
  /** `${runId}:${revisionHash}:${adapterType}` — the adapter must be idempotent on it. */
  idempotencyKey: string;
  revisionHash: string;
  page: CmsPage;
  /** Rendered document the hunks were drafted against (renderSectionsMarkdown of the crawl snapshot). */
  before: string;
  /** Rendered document with the effective (approved + edited) hunks applied. */
  after: string;
  /** unifiedDiff(before, after, <content path>). */
  diff: string;
  hunks: RefreshHunk[];
  summary: string;
}

export interface PreviewResult {
  resolvedBranch?: string;
  adapterType: CmsAdapterType;
  mode: string;
  target: string;
  diff: string;
  after: string;
}

/**
 * github local:  externalRef = merge SHA;      details { branch, commitSha, mergeSha, repoPath, files, diff, ... }
 * github remote: externalRef = PR html_url;    details { branch, commitSha, prNumber, ... }
 * webhook:       externalRef = receiver ackId; details { deliveryId, url, attempts, ... }
 * `details.diff` (when a string) is the adapter's own diff of what it published (e.g. real `git diff`).
 */
export interface PublishResult {
  adapterType: CmsAdapterType;
  mode: string;
  externalRef: string;
  details: Record<string, unknown>;
}

export interface RollbackRequest {
  workspaceId: string;
  runId: string;
  /** The publication's idempotency key (rollbacks are idempotent on it too). */
  idempotencyKey: string;
  page: CmsPage;
  /** cms_publications row; `payload.details` holds the PublishResult.details persisted at publish time. */
  publication: { id: string; externalRef: string | null; payload: unknown };
  before: string;
  after: string;
}

export interface RollbackResult {
  rollbackRef: string;
  details: Record<string, unknown>;
}

export interface CmsHealth {
  adapterType: CmsAdapterType;
  mode: string;
  ok: boolean;
  details: Record<string, unknown>;
  error?: string;
}

export interface CmsAdapter {
  readonly type: CmsAdapterType;
  readonly mode: string;
  preview(req: PublishRequest): Promise<PreviewResult>;
  /** MUST be idempotent per idempotencyKey (re-call after a crash = same result, no duplicate). */
  publish(req: PublishRequest): Promise<PublishResult>;
  /** Idempotent too. */
  rollback(req: RollbackRequest): Promise<RollbackResult>;
  healthCheck(): Promise<CmsHealth>;
}

/* ------------------------------------------------------------------ */
/* Adapter options                                                     */
/* ------------------------------------------------------------------ */

export interface GitHubPrAdapterOptions {
  /** Force a mode. Default: "remote" when token + repo are configured, else "local". */
  mode?: "local" | "remote";
  /** Remote: default env GITHUB_TOKEN. */
  token?: string;
  /** Remote: "owner/name", default env GITHUB_REPO. */
  repo?: string;
  /** Remote: REST base URL, default env GITHUB_API_URL ?? "https://api.github.com". */
  apiUrl?: string;
  /** Remote: base branch, default env GITHUB_BASE_BRANCH ?? the repository's default branch. */
  baseBranch?: string;
  /** Directory inside the repo holding one Markdown file per page (default env GITHUB_CONTENT_DIR ?? "content"). */
  contentDir?: string;
  /** Local: mirror root, default `${DATA_DIR}/content-mirror` (each workspace gets `<root>/<workspaceId>/`). */
  mirrorRoot?: string;
  /** Remote: fetch implementation (default global fetch). */
  fetch?: typeof fetch;
  /** Remote: per-request timeout (default 30 s). */
  timeoutMs?: number;
}

export interface WebhookCmsAdapterOptions {
  /** Target URL override (default workspace.webhookUrl ?? `${API_BASE_URL ?? http://127.0.0.1:${PORT ?? 3001}}/api/webhook-receiver`). */
  url?: string;
  fetch?: typeof fetch;
  /** Attempts per delivery (default 3). */
  maxAttempts?: number;
  /** Backoff before attempt n+1 = baseDelayMs × 2^(n-1) (default 500 ms). */
  baseDelayMs?: number;
  /** Per-attempt timeout (default 10 s). */
  timeoutMs?: number;
}

export interface CmsAdapterOptions {
  github?: GitHubPrAdapterOptions;
  webhook?: WebhookCmsAdapterOptions;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Retryable CMS failure (network error, 5xx, transient git failure). */
export class CmsError extends Error {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** A failure retrying cannot fix (4xx, misconfiguration, content conflict). `retryable = false` for runStep. */
export class CmsPermanentError extends NonRetryableError {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The CMS document no longer matches the snapshot the hunks were drafted against. */
export class CmsConflictError extends CmsPermanentError {}
