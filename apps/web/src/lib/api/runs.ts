/**
 * Approval Inbox: run reads, per-hunk review, bulk approve, run reject, publish, rollback, preview
 * (apps/api/src/routes/{runs,review}.ts). Response types live in ./types/runs.ts (type-only, proven by
 * apps/api/src/api/web-contract.typetest.ts).
 */
import type { RejectionReason } from "@maintouch/shared";
import { UUID_RE } from "../format";
import { get, post } from "./http";
import type { CmsAdapterType } from "./types/adapter";
import type {
  BulkApproveResult,
  ListRunsQuery,
  PreviewResult,
  PublishResult,
  RejectRunResult,
  ReviewHunkBody,
  ReviewHunkResult,
  RollbackResult,
  RunDetail,
  RunList,
  RunPublications,
  RunSteps,
} from "./types/runs";

export type * from "./types/common";
export type * from "./types/runs";

/* ---------------- reads ---------------- */

/** Newest first. `state` may list several states (sent as `?state=a,b`). */
export const listRuns = (ws: string, q: ListRunsQuery = {}, signal?: AbortSignal) =>
  get<RunList>(
    `/workspaces/${ws}/runs`,
    {
      state: typeof q.state === "string" ? q.state : q.state?.join(","),
      trigger: q.trigger,
      q: q.q,
      pageId: q.pageId,
      ids: q.ids?.join(","),
      limit: q.limit,
      offset: q.offset,
    },
    signal,
  );

export const checkRunSource = (runId: string, signal?: AbortSignal) =>
  get<{ status: "matched" | "different" | "missing"; baseSha: string; filePath: string;
    branch: string; repo: string; checkedAt: string }>(`/runs/${runId}/source-check`, undefined, signal);

export const getRun = (runId: string, signal?: AbortSignal) => get<RunDetail>(`/runs/${runId}`, undefined, signal);

/** A deep link can refer to an older run, an unknown id, or a run belonging to a different website. */
export async function findWorkspaceRun(ws: string, id: string, signal?: AbortSignal) {
  if (!UUID_RE.test(id)) return null;
  return (await listRuns(ws, { ids: [id], limit: 1 }, signal)).items.find((item) => item.id === id) ?? null;
}

/** Step attempts with their persisted input / output (the full timeline). */
export const getRunSteps = (runId: string, signal?: AbortSignal) => get<RunSteps>(`/runs/${runId}/steps`, undefined, signal);

export const getRunPublications = (runId: string, signal?: AbortSignal) =>
  get<RunPublications>(`/runs/${runId}/publications`, undefined, signal);

/**
 * What the adapter would publish for the approved hunks (no CMS side effects). Problems come back in
 * `problems` / `ok: false`; it throws 422 `publish_error` only when no hunk is approved yet.
 */
export const previewRun = (runId: string, adapter?: CmsAdapterType, signal?: AbortSignal) =>
  get<PreviewResult>(`/runs/${runId}/preview`, { adapter }, signal);

/* ---------------- review ---------------- */

/**
 * approve | edit (editedText required; 422 when it breaks an invariant, details.failedChecks) | reject (reason
 * required; also returns the proposed rule + regression case). 409 when the run is no longer awaiting_approval.
 */
export const reviewHunk = (runId: string, hunkId: string, body: ReviewHunkBody) =>
  post<ReviewHunkResult>(`/runs/${runId}/hunks/${hunkId}/review`, body);

/** Approves the gate-eligible pending hunks (all pending by default). Blocked edits require individual review. */
export const bulkApprove = (runId: string, body: { hunkIds?: string[] } = {}) =>
  post<BulkApproveResult>(`/runs/${runId}/bulk-approve`, body);

/** Rejects every pending hunk and the run (awaiting_approval → rejected), seeding one rule + regression case. */
export const rejectRun = (runId: string, body: { reason: RejectionReason; note?: string; versions?: Record<string, number> }) =>
  post<RejectRunResult>(`/runs/${runId}/reject`, body);

export const closeStaleDraft = (runId: string, expectedPageHash: string) =>
  post<{ runId: string; state: "rejected"; reviewNote: string }>(`/runs/${runId}/close-stale`, { expectedPageHash, confirmed: true });

/* ---------------- publishing ---------------- */

/**
 * Requests the publish (202, a job runs it: watch SSE `run.state` / `publication`). A repeat answers 200 with
 * `alreadyPublished: true` and starts nothing. Default adapter: the workspace's cmsAdapter.
 */
export const publishRun = (runId: string, body: { adapterType?: CmsAdapterType; previewToken?: string; resolvedBranch?: string; leaveOutUnfinished?: boolean } = {}) =>
  post<PublishResult>(`/runs/${runId}/publish`, body);

/** Rolls back `publicationId`, else the run's latest published publication. Idempotent (`duplicate: true`). */
export const rollbackRun = (runId: string, body: { publicationId?: string } = {}) =>
  post<RollbackResult>(`/runs/${runId}/rollback`, body);
