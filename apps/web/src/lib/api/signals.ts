/**
 * AEO visibility, dry-run priorities, cooldowns, cost ledger and pages (apps/api/src/routes/{signals,workspaces}.ts).
 * Response types live in ./types/signals.ts.
 */
import { get, post } from "./http";
import type {
  AeoView,
  CostBreakdown,
  DailyCallLimit,
  CostGroupBy,
  Cooldowns,
  PageDetail,
  PageList,
  PageListQuery,
  PriorityList,
  PriorityQuery,
} from "./types/signals";

export type * from "./types/signals";

/** Latest probe batch unless `batchId` is given (404 for an unknown batch). */
export const getAeo = (ws: string, q: { batchId?: string } = {}, signal?: AbortSignal) =>
  get<AeoView>(`/workspaces/${ws}/aeo`, { batchId: q.batchId }, signal);

/** Ranked refresh candidates without creating runs (memoized server-side; `fresh: true` recomputes). */
export const getPriorities = (ws: string, q: PriorityQuery = {}, signal?: AbortSignal) =>
  get<PriorityList>(`/workspaces/${ws}/priorities`, { limit: q.limit, batchId: q.batchId, fresh: q.fresh }, signal);

export const getCooldowns = (ws: string, signal?: AbortSignal) => get<Cooldowns>(`/workspaces/${ws}/cooldowns`, undefined, signal);

/** LLM cost ledger grouped by purpose / page / prompt / run; `since` is an ISO date or datetime. */
export const getCosts = <G extends CostGroupBy>(ws: string, q: { groupBy: G; since?: string }, signal?: AbortSignal) =>
  get<CostBreakdown<G>>(`/workspaces/${ws}/costs`, { groupBy: q.groupBy, since: q.since }, signal);

export const getCallLimit = (ws: string, signal?: AbortSignal) =>
  get<DailyCallLimit>(`/workspaces/${ws}/costs/limit`, undefined, signal);

export const updateCallLimit = (ws: string, limit: number | null, expected: number | null) =>
  post<DailyCallLimit>(`/workspaces/${ws}/costs/limit`, { limit, expected });

/** Sorted by page type, then path. */
export const listPages = (ws: string, q: PageListQuery = {}, signal?: AbortSignal) =>
  get<PageList>(`/workspaces/${ws}/pages`, { type: q.type, q: q.q?.trim(), locked: q.locked, limit: q.limit, offset: q.offset }, signal);

export const getPage = (ws: string, pageId: string, signal?: AbortSignal) =>
  get<PageDetail>(`/workspaces/${ws}/pages/${pageId}`, undefined, signal);

export interface AeoProbeJob {
  workspaceId: string;
  status: "idle" | "queued" | "running" | "completed" | "partial" | "failed";
  jobId: string | null;
  batchId: string | null;
  runsPerPrompt: number;
  promptCount: number;
  engineCount: number;
  total: number;
  ok: number;
  errors: number;
  error: string | null;
  nextPlan?: { promptCount: number; engineCount: number; generatePrompts: boolean; questions?: { id: string; text: string }[] };
}

export const getProbeJob = (ws: string, signal?: AbortSignal) =>
  get<AeoProbeJob>(`/workspaces/${ws}/aeo/probe`, undefined, signal);

export const saveProbeQuestions = (ws: string, questions: string[], expected: string[]) =>
  post<AeoProbeJob>(`/workspaces/${ws}/aeo/questions`, { questions, expected });

export const startProbeJob = (ws: string, body: ({ runsPerPrompt: 1 | 2 | 3; questionIds?: string[] } | { retryBatchId: string }) & { requestId: string }) =>
  post<AeoProbeJob>(`/workspaces/${ws}/aeo/probe`, body);
