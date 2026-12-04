/**
 * AEO visibility, dry-run priorities, cooldowns, cost ledger and pages (apps/api/src/routes/{signals,workspaces}.ts).
 * Response types live in ./types/signals.ts.
 */
import { get } from "./http";
import type {
  AeoView,
  CostBreakdown,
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

/** Sorted by page type, then path. */
export const listPages = (ws: string, q: PageListQuery = {}, signal?: AbortSignal) =>
  get<PageList>(`/workspaces/${ws}/pages`, { type: q.type, q: q.q?.trim(), locked: q.locked, limit: q.limit, offset: q.offset }, signal);

export const getPage = (ws: string, pageId: string, signal?: AbortSignal) =>
  get<PageDetail>(`/workspaces/${ws}/pages/${pageId}`, undefined, signal);
