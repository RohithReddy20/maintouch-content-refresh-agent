/**
 * AEO visibility, dry-run priorities, cooldowns, cost ledger and pages (apps/api/src/api/queries/{signals,costs,pages}.ts,
 * src/aeo/stability.ts, src/prioritize/prioritize.ts). Type-only; see ./common.ts for the timestamp convention.
 */
import type { AeoStability, GscSource, InternalLink, PageType, PriorityBreakdown, RunState } from "@maintouch/shared";
import type { CmsAdapterType } from "./adapter";
import type { CooldownStatus, Paginated, PageVersion, PublicationStatus, RunTrigger } from "./common";

/* ------------------------------------------------------------------ */
/* AEO                                                                 */
/* ------------------------------------------------------------------ */

export interface AeoBatch {
  batchId: string;
  probes: number;
  /** Probes that succeeded. */
  ok: number;
  startedAt: string;
  finishedAt: string;
}

export interface CountedItem {
  name: string;
  /** Successful runs that cited / mentioned it (not raw occurrences). */
  runs: number;
}

export type NonCompetitorCategory =
  | "own_brand"
  | "analytics_platform"
  | "review_site"
  | "ai_engine"
  | "community_or_media"
  | "infrastructure_or_automation";

export interface ExcludedNonCompetitor extends CountedItem {
  category: NonCompetitorCategory;
}

export interface AeoPromptSummary {
  repeated?: boolean;
  promptId: string;
  text: string;
  intent: string;
  topic: string;
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  /** Over successful runs across all engines; null when none succeeded. */
  mentionRate: number | null;
  /** e.g. "2/6" across engines. */
  label: string;
  citedRuns: number;
  citationRate: number | null;
  byEngine: AeoStability[];
  topCitedDomains: CountedItem[];
  topCompetitors: CountedItem[];
  costUsd: number;
  costIsEstimate: boolean;
  inputTokens: number;
  outputTokens: number;
}

export interface AeoEngineSlotSummary {
  slot: string;
  /** Exact engine strings that answered in this slot (incl. fallbacks), most frequent first. */
  engines: string[];
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  mentionRate: number | null;
  fallbackRuns: number;
}

export interface AeoSummary {
  competitorOverlap?: { name: string; together: number; withoutBrand: number }[];
  batchId: string;
  prompts: AeoPromptSummary[];
  overall: {
    runs: number;
    okRuns: number;
    errorRuns: number;
    mentions: number;
    mentionRate: number | null;
    citedRuns: number;
    citationRate: number | null;
  };
  engineSlots: AeoEngineSlotSummary[];
  enginesUsed: string[];
  topCitedDomains: CountedItem[];
  /** Competing vendors only. */
  topCompetitors: CountedItem[];
  /** Names the extractor returned that are not competitors (analytics, review sites, AI engines, own brand, …). */
  excludedNonCompetitors: ExcludedNonCompetitor[];
  cost: {
    totalUsd: number;
    estimatedUsd: number;
    reportedUsd: number;
    costIsEstimate: boolean;
    inputTokens: number;
    outputTokens: number;
    avgLatencyMs: number;
  };
}

/** One probe answer (aeo_probe_runs row, answer truncated). */
export interface AeoSample {
  domainUrl?: boolean;
  id: string;
  /** Exact engine used, e.g. "claude-cli:haiku (fallback from codex)". */
  engine: string;
  engineFamily: string;
  model: string;
  persona: string;
  runIndex: number;
  status: "ok" | "error";
  error: string | null;
  /** Engine this run fell back from, if any. */
  fallbackFrom: string | null;
  brandMentioned: boolean;
  brandCited: boolean;
  costUsd: number;
  costIsEstimate: boolean;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  answerChars: number;
  /** First 360 characters of the answer. */
  answerExcerpt: string;
  competitorsMentioned: string[];
  citedDomains: string[];
  citedUrls: string[];
  mentionCount: number;
  createdAt: string;
}

/** One prompt × engine-slot cell of the matrix. */
export interface AeoMatrixCell {
  /** "engine_a" | "engine_b" … */
  slot: string;
  /** "<mentions>/<okRuns>". */
  label: string;
  runs: number;
  okRuns: number;
  mentions: number;
  cited: number;
  enginesUsed: string[];
  fallbackRuns: number;
  samples: AeoSample[];
}

export interface AeoMatrixRow {
  promptId: string;
  text: string;
  intent: string;
  topic: string;
  label: string;
  mentionRate: number | null;
  citationRate: number | null;
  costUsd: number;
  costIsEstimate: boolean;
  /** One cell per engine slot, same order in every row. */
  slots: AeoMatrixCell[];
}

/** GET /workspaces/:ws/aeo. With no probe batch yet: batchId null, summary null, matrix []. */
export interface AeoView {
  batchId: string | null;
  /** Newest first. */
  batches: AeoBatch[];
  dimensions: { prompts: number; engineSlots: number; samplesPerSlot: number };
  summary: AeoSummary | null;
  matrix: AeoMatrixRow[];
}

/* ------------------------------------------------------------------ */
/* Priorities (dry run)                                                */
/* ------------------------------------------------------------------ */

export interface PriorityItem {
  pageId: string;
  url: string;
  title: string;
  score: number;
  breakdown: PriorityBreakdown;
}

export interface PageCluster {
  urls: string[];
  reason: string;
}

/** GET /workspaces/:ws/priorities: ranked candidates, no runs created. */
export interface PriorityList {
  dryRun: boolean;
  generatedAt: string;
  /** Served from the fingerprint-guarded memo (pass fresh: true to recompute). */
  cached: boolean;
  /** GSC source the ranking actually read. */
  gscMode: GscSource;
  gscModeLabel: string;
  workspaceGscMode: GscSource;
  aeoBatchId: string | null;
  limit: number;
  cooldownDays: number;
  /** Top `limit` non-excluded candidates, never two from the same cluster. */
  selected: PriorityItem[];
  /** Every blog candidate, score desc; excluded ones carry breakdown.excluded + exclusionReasons. */
  ranked: PriorityItem[];
  clusters: PageCluster[];
  aeoPromptsUsed: number;
  warnings: string[];
}

export interface PriorityQuery {
  /** Default 5, max 50. */
  limit?: number;
  batchId?: string;
  /** Bypass the memo. */
  fresh?: boolean;
}

/* ------------------------------------------------------------------ */
/* Cooldowns                                                           */
/* ------------------------------------------------------------------ */

export interface CooldownItem extends CooldownStatus {
  pageId: string;
  url: string;
  path: string;
  title: string;
}

/** A run that bypassed the cooldown guard (manual trigger). */
export interface CooldownOverride {
  runId: string;
  pageId: string;
  state: RunState;
  trigger: RunTrigger;
  createdAt: string;
  path: string;
}

export interface Cooldowns {
  cooldownDays: number;
  now: string;
  /** Pages currently in cooldown. */
  active: number;
  /** Pages with a publication or a no-change assessment on the current snapshot, most recent first. */
  items: CooldownItem[];
  overrides: CooldownOverride[];
}

/* ------------------------------------------------------------------ */
/* Costs                                                               */
/* ------------------------------------------------------------------ */

export type CostGroupBy = "purpose" | "page" | "prompt" | "run";

export interface CostTotals {
  calls: number;
  failedCalls: number;
  /** Rows reporting zero in all token fields. Actual usage can be unknown. */
  zeroTokenCalls: number;
  costUsd: number;
  estimatedUsd: number;
  reportedUsd: number;
  /** Some of the cost is estimated (e.g. codex CLI probes). */
  costIsEstimate: boolean;
  allEstimated: boolean;
  estimatedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  models: string[];
  purposes: string[];
  firstAt: string | null;
  lastAt: string | null;
}

/** `meta` per groupBy; every value is null in the unattributed bucket (key null). */
export interface CostGroupMeta {
  purpose: Record<string, never>;
  page: { url: string | null; path: string | null; title: string | null };
  prompt: { intent: string | null };
  run: {
    state: RunState | null;
    trigger: RunTrigger | null;
    runCreatedAt: string | null;
    pageId: string | null;
    path: string | null;
    url: string | null;
  };
}

export interface CostGroup<G extends CostGroupBy = CostGroupBy> extends CostTotals {
  /** purpose / pageId / promptId / runId; null = the unattributed bucket (always last). */
  key: string | null;
  label: string;
  meta: CostGroupMeta[G];
}

export interface DailyCallLimit {
  limit: number | null;
  used: number;
  day: string;
}

export interface CostBreakdown<G extends CostGroupBy = CostGroupBy> {
  callLimit: DailyCallLimit;
  groupBy: G;
  since: string | null;
  /** Declared nullable by the API, but the ungrouped aggregate always yields one row (zeros on an empty ledger). */
  totals: CostTotals | null;
  /** Cost desc, the unattributed bucket last. */
  groups: CostGroup<G>[];
}

/* ------------------------------------------------------------------ */
/* Pages                                                               */
/* ------------------------------------------------------------------ */

export interface PageListItem {
  id: string;
  url: string;
  path: string;
  pageType: PageType;
  title: string;
  h1: string;
  wordCount: number;
  httpStatus: number;
  lockReason: string | null;
  publishedAt: string | null;
  modifiedAt: string | null;
  lastCrawledAt: string | null;
  lastPublishedAt: string | null;
  internalLinkCount: number;
  sectionCount: number;
  /** lockedFlag OR lockedPath. */
  locked: boolean;
  /** pages.locked (set at crawl time). */
  lockedFlag: boolean;
  /** Path is auto-locked or locked by the brand profile. */
  lockedPath: boolean;
  lockedSectionCount: number;
  inCooldown: boolean;
  cooldownEndsAt: string | null;
  /** The page's non-terminal run, if any. */
  activeRun: { id: string; state: RunState } | null;
}

export type PageList = Paginated<PageListItem>;

export interface PageListQuery {
  type?: PageType;
  /** Substring of title / h1 / path. */
  q?: string;
  locked?: boolean;
  /** Default 50, max 200. */
  limit?: number;
  offset?: number;
}

/** pages row without sections / links (markdown included). */
export interface PageRecord {
  id: string;
  workspaceId: string;
  url: string;
  path: string;
  pageType: PageType;
  title: string;
  h1: string;
  metaDescription: string;
  canonicalUrl: string;
  publishedAt: string | null;
  modifiedAt: string | null;
  sitemapLastmod: string | null;
  httpStatus: number;
  contentHash: string;
  wordCount: number;
  markdown: string;
  locked: boolean;
  lockReason: string | null;
  /** Section anchors locked at crawl time. */
  lockedSections: string[];
  rawHtmlBytes: number;
  lastCrawledAt: string | null;
  lastPublishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PageSectionSummary {
  heading: string;
  anchor: string;
  /** 1 = intro, 2 = H2, 3 = H3. */
  level: number;
  order: number;
  chars: number;
  locked: boolean;
}

export interface PagePublication {
  id: string;
  refreshRunId: string;
  adapterType: CmsAdapterType;
  idempotencyKey: string;
  revisionHash: string;
  status: PublicationStatus;
  externalRef: string | null;
  rollbackRef: string | null;
  error: string | null;
  publishedAt: string | null;
  rolledBackAt: string | null;
  createdAt: string;
}

export interface PageRun {
  id: string;
  state: RunState;
  trigger: RunTrigger;
  priorityScore: number | null;
  autoApprovable: boolean | null;
  createdAt: string;
  updatedAt: string;
}

export interface GscWindow {
  /** Week start "YYYY-MM-DD". */
  from: string;
  to: string;
  clicks: number;
  impressions: number;
  ctr: number;
}

/** GSC signals for one page (live rows preferred when both sources exist). */
export interface GscPageSummary {
  source: GscSource;
  weeks: number;
  comparable?: boolean;
  firstWindow: GscWindow;
  lastWindow: GscWindow;
  clicksChangePct: number | null;
  ctrChangePct: number | null;
  topQueries: { query: string; clicks: number; impressions: number; latestPosition: number }[];
}

export interface PageDetail {
  page: PageRecord;
  sections: PageSectionSummary[];
  internalLinkCount: number;
  externalLinkCount: number;
  internalLinks: InternalLink[];
  locks: {
    locked: boolean;
    pageFlag: boolean;
    lockReason: string | null;
    lockedPath: boolean;
    lockedSections: { anchor: string; source: "page" | "profile"; reason: string | null }[];
  };
  cooldown: CooldownStatus;
  /** Newest first, with the snapshot size. */
  versions: (PageVersion & { bytes: number })[];
  publications: PagePublication[];
  /** Latest 20 runs. */
  runs: PageRun[];
  /** null when the page has no GSC rows. */
  gsc: GscPageSummary | null;
}
