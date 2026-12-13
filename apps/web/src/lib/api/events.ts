/** SSE envelopes from `GET /workspaces/:ws/events` (apps/api/src/events/bus.ts). Ids and states only: refetch over REST. */
import type { RunState } from "@maintouch/shared";

export type LiveEvent =
  | { type: "website.activity"; workspaceId: string; archived: boolean; version: number }
  | { type: "run.created"; workspaceId: string; runId: string; pageId: string; trigger: string }
  | { type: "run.state"; workspaceId: string; runId: string; from: RunState; to: RunState; error?: string | null }
  | { type: "run.step"; workspaceId: string; runId: string; step: RunState; status: "running" | "succeeded" | "failed"; attempt: number; runStepId: string }
  | { type: "hunk.reviewed"; workspaceId: string; runId: string; hunkId: string; status: string }
  | { type: "publication"; workspaceId: string; runId: string; publicationId: string; status: string; adapterType: string }
  | { type: "rollback"; workspaceId: string; runId: string; publicationId: string; status: string; adapterType: string }
  | { type: "rule.proposed"; workspaceId: string; ruleId: string; reasonCode: string; hunkId?: string | null }
  | { type: "offer.reviewed"; workspaceId: string; pageId: string }
  | { type: "brand.changed"; workspaceId: string; brandProfileId: string }
  | { type: "rule.decided"; workspaceId: string; ruleId: string; status: "accepted" | "dismissed"; brandProfileId?: string | null }
  | { type: "crawl"; workspaceId: string; status: "started" | "finished" | "failed"; pages?: number; error?: string }
  | { type: "job"; workspaceId: string; queue: string; jobId: string; status: "queued" | "failed" | "completed"; error?: string }
  | { type: "health"; workspaceId: string; alertIds: string[] };

export type LiveEventType = LiveEvent["type"];
export type LiveEventEnvelope = LiveEvent & { id: string; at: string };

export const LIVE_EVENT_TYPES: readonly LiveEventType[] = [
  "run.created",
  "run.state",
  "run.step",
  "hunk.reviewed",
  "publication",
  "rollback",
  "rule.proposed",
  "rule.decided",
  "brand.changed",
  "website.activity",
  "offer.reviewed",
  "crawl",
  "job",
  "health",
];
