import type { GitHubTarget } from "../cms/github-target.js";
import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  CHANGE_TYPES,
  FACT_CATEGORIES,
  PAGE_TYPES,
  REJECTION_REASONS,
  RUN_STATES,
  type AeoProbeObservation,
  type BrandProfile,
  type CannibalizationConflict,
  type InternalLink,
  type InvariantReport,
  type JudgeOutput,
  type PageSection,
  type PriorityBreakdown,
} from "@maintouch/shared/schemas";

/* ------------------------------------------------------------------ */
/* Enums                                                               */
/* ------------------------------------------------------------------ */

export const CMS_ADAPTER_TYPES = ["github_pr", "webhook"] as const;
export type CmsAdapterType = (typeof CMS_ADAPTER_TYPES)[number];

export const runStateEnum = pgEnum("run_state", RUN_STATES);
export const stepStatusEnum = pgEnum("step_status", ["running", "succeeded", "failed", "skipped"]);
export const pageTypeEnum = pgEnum("page_type", PAGE_TYPES);
export const changeTypeEnum = pgEnum("change_type", CHANGE_TYPES);
export const riskLevelEnum = pgEnum("risk_level", ["low", "medium", "high"]);
export const claimStatusEnum = pgEnum("claim_status", ["verified", "needs_review", "ungrounded"]);
export const claimTypeEnum = pgEnum("claim_type", [
  "numeric",
  "date",
  "integration",
  "customer",
  "competitor",
  "capability",
  "other",
]);
export const rejectionReasonEnum = pgEnum("rejection_reason", REJECTION_REASONS);
export const hunkReviewStatusEnum = pgEnum("hunk_review_status", ["pending", "approved", "rejected", "edited"]);
export const factCategoryEnum = pgEnum("fact_category", FACT_CATEGORIES);
export const gscSourceEnum = pgEnum("gsc_source", ["fixture_replay", "live_oauth"]);
export const ruleStatusEnum = pgEnum("rule_status", ["pending", "accepted", "dismissed"]);
export const evalCaseKindEnum = pgEnum("eval_case_kind", ["golden", "regression"]);
export const publicationStatusEnum = pgEnum("publication_status", [
  "pending",
  "published",
  "failed",
  "rolled_back",
]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/* ------------------------------------------------------------------ */
/* Workspaces & pages                                                  */
/* ------------------------------------------------------------------ */

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  siteUrl: text("site_url").notNull().unique(),
  sitemapUrl: text("sitemap_url").notNull(),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  activityVersion: integer("activity_version").notNull().default(0),
  gscAutoSync: boolean("gsc_auto_sync").notNull().default(true),
  dailyCallLimit: integer("daily_call_limit"),
  callDay: date("call_day"),
  dailyCalls: integer("daily_calls").notNull().default(0),
  cooldownDays: integer("cooldown_days").notNull().default(28),
  diffBudget: doublePrecision("diff_budget").notNull().default(0.45),
  gscMode: gscSourceEnum("gsc_mode").notNull().default("fixture_replay"),
  /** Changes on connect and disconnect. Invalidates old consent links, sync results and stale UI actions. */
  gscConnectionVersion: integer("gsc_connection_version").notNull().default(0),
  /** Encrypted GSC refresh token (M2). */
  gscRefreshTokenEnc: text("gsc_refresh_token_enc"),
  /** Encrypted short-lived GSC access token (AES-256-GCM, see lib/crypto.ts). */
  gscAccessTokenEnc: text("gsc_access_token_enc"),
  /** Access-token expiry. */
  gscTokenExpiresAt: timestamp("gsc_token_expires_at", { withTimezone: true }),
  /** GSC property, e.g. "sc-domain:maintouch.com" or "https://maintouch.com/". */
  gscPropertyUrl: text("gsc_property_url"),
  gscBatchId: uuid("gsc_batch_id"),
  gscLastSyncAt: timestamp("gsc_last_sync_at", { withTimezone: true }),
  gscLastError: text("gsc_last_error"),
  startUrl: text("start_url"),
  crawlCoverage: jsonb("crawl_coverage").$type<import("../crawler/coverage.js").CrawlCoverage>(),
  lastCrawlAt: timestamp("last_crawl_at", { withTimezone: true }),
  /** Existing installations with no saved target retain the process-level GitHub settings. */
  githubTarget: jsonb("github_target").$type<GitHubTarget>(),
  /** Default CMS adapter for publishes. */
  cmsAdapter: text("cms_adapter").$type<CmsAdapterType>().notNull().default("github_pr"),
  /** Webhook CMS endpoint; null = built-in loopback receiver (/api/webhook-receiver). */
  webhookUrl: text("webhook_url"),
  /** Encrypted HMAC signing secret for the webhook adapter (generated on first use). */
  webhookSecretEnc: text("webhook_secret_enc"),
  /** Weekly scheduled refresh (opt-in: scheduled runs spend real LLM budget). */
  scheduleEnabled: boolean("schedule_enabled").notNull().default(false),
  scheduleCron: text("schedule_cron").notNull().default("0 6 * * 1"),
  /** Max refresh runs the scheduler starts per tick. */
  scheduleMaxRuns: integer("schedule_max_runs").notNull().default(3),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const pages = pgTable(
  "pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    path: text("path").notNull(),
    pageType: pageTypeEnum("page_type").notNull(),
    title: text("title").notNull(),
    h1: text("h1").notNull(),
    metaDescription: text("meta_description").notNull().default(""),
    canonicalUrl: text("canonical_url").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    modifiedAt: timestamp("modified_at", { withTimezone: true }),
    sitemapLastmod: timestamp("sitemap_lastmod", { withTimezone: true }),
    httpStatus: integer("http_status").notNull(),
    /** Failed fetch is separate from the last successful text, status and timestamp. */
    latestFetchFailure: jsonb("latest_fetch_failure").$type<{ at: string; status: number | null }>(),
    contentHash: text("content_hash").notNull(),
    wordCount: integer("word_count").notNull(),
    markdown: text("markdown").notNull(),
    sections: jsonb("sections").$type<PageSection[]>().notNull(),
    internalLinks: jsonb("internal_links").$type<InternalLink[]>().notNull(),
    externalLinks: jsonb("external_links").$type<string[]>().notNull(),
    locked: boolean("locked").notNull().default(false),
    lockReason: text("lock_reason"),
    lockedSections: jsonb("locked_sections").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    rawHtmlBytes: integer("raw_html_bytes").notNull(),
    lastCrawledAt: timestamp("last_crawled_at", { withTimezone: true }).notNull(),
    /** Last time the agent published a refresh to this page (drives the cooldown). */
    lastPublishedAt: timestamp("last_published_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("pages_workspace_url_uq").on(t.workspaceId, t.url),
    index("pages_workspace_type_idx").on(t.workspaceId, t.pageType),
    index("pages_title_trgm_idx").using("gin", sql`${t.title} gin_trgm_ops`),
    index("pages_h1_trgm_idx").using("gin", sql`${t.h1} gin_trgm_ops`),
  ],
);

export const pageVersions = pgTable(
  "page_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    markdown: text("markdown").notNull(),
    contentHash: text("content_hash").notNull(),
    /** pre_publish = snapshot taken immediately before a publish (the rollback target). */
    source: text("source").$type<"crawl" | "pre_publish" | "publish" | "rollback">().notNull(),
    refreshRunId: uuid("refresh_run_id"),
    cmsPublicationId: uuid("cms_publication_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("page_versions_page_version_uq").on(t.pageId, t.version)],
);

/* ------------------------------------------------------------------ */
/* Brand context                                                       */
/* ------------------------------------------------------------------ */

export const brandProfiles = pgTable(
  "brand_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    active: boolean("active").notNull().default(true),
    profile: jsonb("profile").$type<BrandProfile>().notNull(),
    sourcePageUrls: jsonb("source_page_urls").$type<string[]>().notNull(),
    extractionModel: text("extraction_model").notNull(),
    /**
     * Profile version whose brand_facts rows this version uses. Null = this version owns its facts.
     * Rule-accept versions inherit facts instead of copying 600+ rows (see factsProfileIdOf in refresh/context.ts).
     */
    factsProfileId: uuid("facts_profile_id"),
    /** A versioned exclusion list. Historical quotations and their IDs stay intact. */
    retiredFactIds: uuid("retired_fact_ids").array().notNull().default([]),
    /** Why this version exists, e.g. "accepted proposed rule <id>: …". */
    changeNote: text("change_note"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("brand_profiles_ws_version_uq").on(t.workspaceId, t.version)],
);

export const brandFacts = pgTable(
  "brand_facts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    brandProfileId: uuid("brand_profile_id")
      .notNull()
      .references(() => brandProfiles.id, { onDelete: "cascade" }),
    sourcePageId: uuid("source_page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    category: factCategoryEnum("category").notNull(),
    statement: text("statement").notNull(),
    sourceUrl: text("source_url").notNull(),
    evidenceSnippet: text("evidence_snippet").notNull(),
    confidence: doublePrecision("confidence").notNull(),
    verifiedVerbatim: boolean("verified_verbatim").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("brand_facts_ws_idx").on(t.workspaceId),
    index("brand_facts_statement_trgm_idx").using("gin", sql`${t.statement} gin_trgm_ops`),
  ],
);

export const offerReviews = pgTable("offer_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  pageId: uuid("page_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
  evidenceHash: text("evidence_hash").notNull(),
  decision: text("decision").$type<"valid" | "expired" | "unresolved">().notNull(),
  note: text("note").notNull(),
  createdAt: createdAt(),
}, t => [index("offer_reviews_page_idx").on(t.pageId, t.createdAt)]);

export const proposedRules = pgTable("proposed_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  sourceHunkId: uuid("source_hunk_id"),
  sourceRunId: uuid("source_run_id"),
  reasonCode: rejectionReasonEnum("reason_code").notNull(),
  ruleType: text("rule_type").notNull(),
  ruleText: text("rule_text").notNull(),
  /** Machine-applicable form of the rule (see ProposedRulePayload in feedback/). */
  rulePayload: jsonb("rule_payload").$type<unknown>(),
  reviewerNote: text("reviewer_note"),
  status: ruleStatusEnum("status").notNull().default("pending"),
  /** brand_profiles version created when the rule was accepted. */
  appliedProfileId: uuid("applied_profile_id"),
  /** eval_cases row appended for the same rejection. */
  evalCaseId: uuid("eval_case_id"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/* ------------------------------------------------------------------ */
/* Signals: GSC + AEO                                                  */
/* ------------------------------------------------------------------ */

export const gscMetrics = pgTable(
  "gsc_metrics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    query: text("query").notNull(),
    /** Week start date (weekly granularity). */
    date: date("date").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    ctr: doublePrecision("ctr").notNull(),
    position: doublePrecision("position").notNull(),
    batchId: uuid("batch_id"),
    source: gscSourceEnum("source").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("gsc_metrics_page_idx").on(t.pageId, t.date),
    uniqueIndex("gsc_metrics_uq").on(t.pageId, t.query, t.date, t.source),
  ],
);

export const aeoPrompts = pgTable("aeo_prompts", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  intent: text("intent").notNull(),
  topic: text("topic").notNull(),
  active: boolean("active").notNull().default(true),
  generatedBy: text("generated_by").notNull(),
  createdAt: createdAt(),
});

export const aeoProbeRuns = pgTable(
  "aeo_probe_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    promptId: uuid("prompt_id")
      .notNull()
      .references(() => aeoPrompts.id, { onDelete: "cascade" }),
    /** Groups the 48 runs of one probing sweep. */
    batchId: uuid("batch_id").notNull(),
    /** Logical engine slot ("engine_a" | "engine_b"). */
    engineSlot: text("engine_slot").notNull(),
    /** Exact engine actually used, e.g. "claude-cli:sonnet" or "codex-cli:gpt-5.5" or "claude-cli:haiku (fallback from codex)". */
    engine: text("engine").notNull(),
    engineFamily: text("engine_family").notNull(),
    model: text("model").notNull(),
    persona: text("persona").notNull(),
    runIndex: integer("run_index").notNull(),
    answer: text("answer").notNull(),
    observation: jsonb("observation").$type<AeoProbeObservation>().notNull(),
    brandMentioned: boolean("brand_mentioned").notNull(),
    brandCited: boolean("brand_cited").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    costUsd: doublePrecision("cost_usd").notNull(),
    costIsEstimate: boolean("cost_is_estimate").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    status: text("status").$type<"ok" | "error">().notNull(),
    error: text("error"),
    fallbackFrom: text("fallback_from"),
    createdAt: createdAt(),
  },
  (t) => [
    index("aeo_probe_runs_prompt_idx").on(t.promptId, t.engineSlot),
    uniqueIndex("aeo_probe_runs_uq").on(t.batchId, t.promptId, t.engineSlot, t.runIndex),
  ],
);

/* ------------------------------------------------------------------ */
/* Refresh runs (durable state machine)                                */
/* ------------------------------------------------------------------ */

export const refreshRuns = pgTable(
  "refresh_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    state: runStateEnum("state").notNull().default("queued"),
    trigger: text("trigger").$type<"m1_eval" | "manual" | "schedule">().notNull(),
    brandProfileId: uuid("brand_profile_id").references(() => brandProfiles.id, { onDelete: "set null" }),
    priorityScore: doublePrecision("priority_score"),
    priorityBreakdown: jsonb("priority_breakdown").$type<PriorityBreakdown>(),
    /** Content hash of the page snapshot the hunks were drafted against. */
    baseContentHash: text("base_content_hash"),
    /** Hash of the (accepted) hunk set — part of the publish idempotency key. */
    revisionHash: text("revision_hash"),
    llmProvider: text("llm_provider"),
    draftModel: text("draft_model"),
    autoApprovable: boolean("auto_approvable"),
    /** Explicit override of the page cooldown guard (manual trigger only). */
    cooldownOverride: boolean("cooldown_override").notNull().default(false),
    /** Adapter chosen when the run entered `publishing` (crash-resume reads it). */
    publishAdapter: text("publish_adapter").$type<CmsAdapterType>(),
    /** Why the drafter concluded this snapshot needs no edits. */
    noChangeReason: text("no_change_reason"),
    /** Reviewer note when the whole run is rejected. */
    reviewNote: text("review_note"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    totalCostUsd: doublePrecision("total_cost_usd").notNull().default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("refresh_runs_page_state_idx").on(t.pageId, t.state)],
);

export const runSteps = pgTable(
  "run_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    refreshRunId: uuid("refresh_run_id")
      .notNull()
      .references(() => refreshRuns.id, { onDelete: "cascade" }),
    step: runStateEnum("step").notNull(),
    status: stepStatusEnum("status").notNull(),
    attempt: integer("attempt").notNull().default(1),
    input: jsonb("input").$type<unknown>(),
    output: jsonb("output").$type<unknown>(),
    error: text("error"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("run_steps_run_idx").on(t.refreshRunId, t.startedAt)],
);

export const refreshHunks = pgTable(
  "refresh_hunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    refreshRunId: uuid("refresh_run_id")
      .notNull()
      .references(() => refreshRuns.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    sectionHeading: text("section_heading").notNull(),
    anchor: text("anchor").notNull(),
    changeType: changeTypeEnum("change_type").notNull(),
    originalText: text("original_text").notNull(),
    proposedText: text("proposed_text").notNull(),
    rationale: text("rationale").notNull(),
    evidenceSignals: jsonb("evidence_signals").$type<string[]>().notNull(),
    citedUrls: jsonb("cited_urls").$type<string[]>().notNull(),
    riskLevel: riskLevelEnum("risk_level").notNull(),
    invariantsPassed: boolean("invariants_passed").notNull(),
    invariantViolations: jsonb("invariant_violations").$type<string[]>().notNull(),
    cannibalization: jsonb("cannibalization").$type<CannibalizationConflict[]>().notNull(),
    reviewStatus: hunkReviewStatusEnum("review_status").notNull().default("pending"),
    reviewVersion: integer("review_version").notNull().default(0),
    rejectionReason: rejectionReasonEnum("rejection_reason"),
    rejectionNote: text("rejection_note"),
    editedText: text("edited_text"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("refresh_hunks_run_ordinal_uq").on(t.refreshRunId, t.ordinal)],
);

/** One active exception per edit. Superseded receipts remain local for historical review. */
export const reviewExceptions = pgTable(
  "review_exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    refreshRunId: uuid("refresh_run_id").notNull().references(() => refreshRuns.id, { onDelete: "cascade" }),
    hunkId: uuid("hunk_id").notNull().references(() => refreshHunks.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    wording: text("wording").notNull(),
    reason: text("reason").notNull(),
    concerns: jsonb("concerns").$type<string[]>().notNull(),
    factIds: jsonb("fact_ids").$type<string[]>().notNull(),
    createdAt: createdAt(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  t => [
    index("review_exceptions_run_idx").on(t.refreshRunId),
    uniqueIndex("review_exceptions_active_uq").on(t.hunkId).where(sql`${t.supersededAt} is null`),
  ],
);

export const claimVerifications = pgTable(
  "claim_verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    refreshRunId: uuid("refresh_run_id")
      .notNull()
      .references(() => refreshRuns.id, { onDelete: "cascade" }),
    hunkId: uuid("hunk_id")
      .notNull()
      .references(() => refreshHunks.id, { onDelete: "cascade" }),
    claim: text("claim").notNull(),
    claimType: claimTypeEnum("claim_type").notNull(),
    status: claimStatusEnum("status").notNull(),
    factId: uuid("fact_id").references(() => brandFacts.id, { onDelete: "set null" }),
    sourceUrl: text("source_url"),
    evidenceSnippet: text("evidence_snippet"),
    evidenceVerbatim: boolean("evidence_verbatim").notNull(),
    downgradedFrom: claimStatusEnum("downgraded_from"),
    origin: text("origin").$type<"llm" | "deterministic">().notNull(),
    reasoning: text("reasoning").notNull(),
    verifierModel: text("verifier_model").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("claim_verifications_run_idx").on(t.refreshRunId)],
);

/* ------------------------------------------------------------------ */
/* Evals                                                               */
/* ------------------------------------------------------------------ */

export const evalCases = pgTable("eval_cases", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  pageId: uuid("page_id").references(() => pages.id, { onDelete: "set null" }),
  refreshRunId: uuid("refresh_run_id").references(() => refreshRuns.id, { onDelete: "set null" }),
  hunkId: uuid("hunk_id").references(() => refreshHunks.id, { onDelete: "set null" }),
  kind: evalCaseKindEnum("kind").notNull(),
  source: text("source").$type<"m1_golden" | "rejection">().notNull(),
  name: text("name").notNull(),
  input: jsonb("input").$type<unknown>().notNull(),
  expectation: jsonb("expectation").$type<unknown>().notNull(),
  createdAt: createdAt(),
});

export const evalRuns = pgTable("eval_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  refreshRunId: uuid("refresh_run_id").references(() => refreshRuns.id, { onDelete: "cascade" }),
  evalCaseId: uuid("eval_case_id").references(() => evalCases.id, { onDelete: "set null" }),
  judgeModel: text("judge_model").notNull(),
  rubricVersion: text("rubric_version").notNull(),
  judge: jsonb("judge").$type<JudgeOutput>().notNull(),
  overallScore: doublePrecision("overall_score").notNull(),
  deterministicPassed: boolean("deterministic_passed").notNull(),
  invariantReport: jsonb("invariant_report").$type<InvariantReport>().notNull(),
  claimSummary: jsonb("claim_summary")
    .$type<{ verified: number; needs_review: number; ungrounded: number }>()
    .notNull(),
  passed: boolean("passed").notNull(),
  gateReasons: jsonb("gate_reasons").$type<string[]>().notNull(),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  createdAt: createdAt(),
});

/* ------------------------------------------------------------------ */
/* Publishing (M2)                                                     */
/* ------------------------------------------------------------------ */

export const cmsPublications = pgTable("cms_publications", {
  id: uuid("id").primaryKey().defaultRandom(),
  refreshRunId: uuid("refresh_run_id")
    .notNull()
    .references(() => refreshRuns.id, { onDelete: "cascade" }),
  pageId: uuid("page_id")
    .notNull()
    .references(() => pages.id, { onDelete: "cascade" }),
  adapterType: text("adapter_type").$type<"github_pr" | "webhook">().notNull(),
  /** runId + revisionHash + adapterType — never double-publish. */
  idempotencyKey: text("idempotency_key").notNull().unique(),
  revisionHash: text("revision_hash").notNull(),
  status: publicationStatusEnum("status").notNull().default("pending"),
  externalRef: text("external_ref"),
  /** Adapter reference of the rollback (revert commit SHA / revert PR URL / webhook delivery id). */
  rollbackRef: text("rollback_ref"),
  /** Unified diff of the published document. */
  diff: text("diff"),
  payload: jsonb("payload").$type<unknown>(),
  error: text("error"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    cmsPublicationId: uuid("cms_publication_id").references(() => cmsPublications.id, { onDelete: "set null" }),
    /** outbound = sent by WebhookCmsAdapter; inbound = received by the loopback receiver. */
    direction: text("direction").$type<"outbound" | "inbound">().notNull(),
    event: text("event").$type<"publish" | "rollback">().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    url: text("url").notNull(),
    attempt: integer("attempt").notNull().default(1),
    statusCode: integer("status_code"),
    signatureValid: boolean("signature_valid"),
    /** Inbound only: true when this idempotency key + event was already applied (acknowledged, not re-applied). */
    duplicate: boolean("duplicate").notNull().default(false),
    payload: jsonb("payload").$type<unknown>().notNull(),
    responseBody: text("response_body"),
    error: text("error"),
    latencyMs: integer("latency_ms"),
    createdAt: createdAt(),
  },
  (t) => [index("webhook_deliveries_key_idx").on(t.idempotencyKey, t.direction)],
);

export const evalSuiteRuns = pgTable("eval_suite_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  trigger: text("trigger").$type<"api" | "schedule" | "test">().notNull(),
  /** Which suites ran: invariants, negative_controls, regressions, judge. */
  suites: jsonb("suites").$type<string[]>().notNull(),
  passed: boolean("passed").notNull(),
  summary: jsonb("summary").$type<unknown>().notNull(),
  results: jsonb("results").$type<unknown>().notNull(),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  durationMs: integer("duration_ms").notNull(),
  createdAt: createdAt(),
});

/* ------------------------------------------------------------------ */
/* Cost ledger                                                         */
/* ------------------------------------------------------------------ */

export const llmCostLedger = pgTable(
  "llm_cost_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    refreshRunId: uuid("refresh_run_id").references(() => refreshRuns.id, { onDelete: "set null" }),
    runStepId: uuid("run_step_id").references(() => runSteps.id, { onDelete: "set null" }),
    aeoProbeRunId: uuid("aeo_probe_run_id"),
    purpose: text("purpose").notNull(),
    provider: text("provider").notNull(),
    engine: text("engine").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull(),
    costIsEstimate: boolean("cost_is_estimate").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    success: boolean("success").notNull(),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [
    index("llm_cost_ledger_run_idx").on(t.refreshRunId),
    index("llm_cost_ledger_purpose_idx").on(t.workspaceId, t.purpose),
  ],
);
