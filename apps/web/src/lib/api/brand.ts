/**
 * Brand Context & Rules: active profile, versions, facts, locked content, banned claims, proposed rules
 * (apps/api/src/routes/{brand,review}.ts). Response types live in ./types/brand.ts.
 */
import { get, post } from "./http";
import type {
  AcceptRuleResult,
  BannedClaims,
  BrandProfileView,
  BrandVersionList,
  DismissRuleResult,
  FactSearchQuery,
  FactSearchResult,
  LockedContent,
  RuleList,
  RuleListQuery,
} from "./types/brand";

export type * from "./types/brand";

/** 404 when the workspace has no active brand profile yet. */
export const getBrand = (ws: string, signal?: AbortSignal) => get<BrandProfileView>(`/workspaces/${ws}/brand`, undefined, signal);

export const listBrandVersions = (ws: string, signal?: AbortSignal) =>
  get<BrandVersionList>(`/workspaces/${ws}/brand/versions`, undefined, signal);

export const searchFacts = (ws: string, q: FactSearchQuery = {}, signal?: AbortSignal) =>
  get<FactSearchResult>(`/workspaces/${ws}/brand/facts`, { q: q.q?.trim(), state: q.state, category: q.category, limit: q.limit, offset: q.offset }, signal);

export const reviewOffer = (ws: string, change: {
  pageId: string; evidenceHash: string; previousId: string | null; decision: "valid" | "expired" | "unresolved"; note: string;
}) => post<{ id: string }>(`/workspaces/${ws}/brand/offers`, change);

export const changeFact = (ws: string, change: {
  profileId: string; factId: string; sourceHash: string; retired: boolean; reason: string;
}) => post<{ id: string; version: number }>(`/workspaces/${ws}/brand/facts`, change);

export const changeLock = (ws: string, change: {
  pageId: string; profileId: string; contentHash: string; anchor: string | null; locked: boolean; reason: string;
}) => post<{ id: string; version: number }>(`/workspaces/${ws}/brand/locked`, change);

export const getLocked = (ws: string, signal?: AbortSignal) => get<LockedContent>(`/workspaces/${ws}/brand/locked`, undefined, signal);

export const getBannedClaims = (ws: string, signal?: AbortSignal) =>
  get<BannedClaims>(`/workspaces/${ws}/brand/banned-claims`, undefined, signal);

/** Newest first. */
export const listRules = (ws: string, q: RuleListQuery = {}, signal?: AbortSignal) =>
  get<RuleList>(`/workspaces/${ws}/rules`, { status: q.status, limit: q.limit, offset: q.offset }, signal);

/** Applies the rule as a new brand profile version. 409 `review_error` when the rule is no longer pending. */
export const acceptRule = (ruleId: string) => post<AcceptRuleResult>(`/rules/${ruleId}/accept`);

/** 409 `review_error` when the rule is no longer pending. */
export const dismissRule = (ruleId: string) => post<DismissRuleResult>(`/rules/${ruleId}/dismiss`);
