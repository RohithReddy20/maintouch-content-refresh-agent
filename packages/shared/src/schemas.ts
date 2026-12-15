import { z } from "zod";

/* ------------------------------------------------------------------ */
/* State machine & enums                                               */
/* ------------------------------------------------------------------ */

export const RUN_STATES = [
  "queued",
  "crawling",
  "prioritizing",
  "drafting",
  "verifying_claims",
  "evaluating",
  "awaiting_approval",
  "publishing",
  "published",
  "rejected",
  "failed",
  "no_changes",
] as const;
export const RunStateSchema = z.enum(RUN_STATES);
export type RunState = z.infer<typeof RunStateSchema>;

export const TERMINAL_RUN_STATES: readonly RunState[] = ["published", "rejected", "failed", "no_changes"];

/** Legal forward transitions. `failed` is reachable from every non-terminal state. */
export const RUN_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  queued: ["crawling", "failed"],
  crawling: ["prioritizing", "failed"],
  prioritizing: ["drafting", "failed"],
  drafting: ["verifying_claims", "no_changes", "failed"],
  verifying_claims: ["evaluating", "failed"],
  evaluating: ["awaiting_approval", "failed"],
  awaiting_approval: ["publishing", "rejected", "failed"],
  publishing: ["published", "failed"],
  published: [],
  rejected: [],
  failed: [],
  no_changes: [],
};

export function canTransition(from: RunState, to: RunState): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export const StepStatusSchema = z.enum(["running", "succeeded", "failed", "skipped"]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const PAGE_TYPES = [
  "home",
  "pricing",
  "legal",
  "contact",
  "demo",
  "about",
  "platform",
  "solution",
  "customer",
  "integration",
  "blog",
  "resource",
  "research",
  "other",
] as const;
export const PageTypeSchema = z.enum(PAGE_TYPES);
export type PageType = z.infer<typeof PageTypeSchema>;

/** Paths that are auto-locked at crawl time (spec §2.3). */
export const AUTO_LOCKED_PATHS = [
  "/",
  "/pricing",
  "/privacy-policy",
  "/terms-of-service",
  "/contact",
  "/demo",
] as const;

export const CHANGE_TYPES = [
  "update_stats",
  "add_aeo_answer",
  "update_date_refs",
  "tighten_structure",
  "add_internal_link",
  "clarify_comparison",
] as const;
export const ChangeTypeSchema = z.enum(CHANGE_TYPES);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

export const RiskLevelSchema = z.enum(["low", "medium", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ClaimStatusSchema = z.enum(["verified", "needs_review", "ungrounded"]);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const ClaimTypeSchema = z.enum([
  "numeric",
  "date",
  "integration",
  "customer",
  "competitor",
  "capability",
  "other",
]);
export type ClaimType = z.infer<typeof ClaimTypeSchema>;

export const REJECTION_REASONS = [
  "factual_error",
  "off_brand_voice",
  "wrong_intent",
  "unverified_claim",
  "locked_cta_touched",
  "too_aggressive",
  "cannibalization_risk",
] as const;
export const RejectionReasonSchema = z.enum(REJECTION_REASONS);
export type RejectionReason = z.infer<typeof RejectionReasonSchema>;

export const HunkReviewStatusSchema = z.enum(["pending", "approved", "rejected", "edited"]);
export type HunkReviewStatus = z.infer<typeof HunkReviewStatusSchema>;

export const FACT_CATEGORIES = [
  "product_capability",
  "integration",
  "customer",
  "positioning",
  "pricing",
  "metric",
  "company",
  "competitor",
] as const;
export const FactCategorySchema = z.enum(FACT_CATEGORIES);
export type FactCategory = z.infer<typeof FactCategorySchema>;

export const GscSourceSchema = z.enum(["fixture_replay", "live_oauth"]);
export type GscSource = z.infer<typeof GscSourceSchema>;

/** Counts from the actual draft context, independent of the model's explanation. */
export const DraftInputsSchema = z.object({
  facts: z.number().int().nonnegative(),
  searchSource: GscSourceSchema.nullable(),
  comparison: z.enum(["none", "incomplete", "available"]),
  strikingQueries: z.number().int().nonnegative(),
  prompts: z.number().int().nonnegative(),
  answerSamples: z.number().int().nonnegative(),
});
export type DraftInputs = z.infer<typeof DraftInputsSchema>;

/* ------------------------------------------------------------------ */
/* Pages                                                               */
/* ------------------------------------------------------------------ */

/** Advisory from the source HTML. Never part of the editable Markdown or a section key. */
const JumpLinkSchema = z.object({
  label: z.string().min(1).max(120),
  current: z.string().regex(/^#[a-zA-Z0-9][\w.:-]{2,159}$/),
  suggested: z.string().regex(/^#[a-zA-Z0-9][\w.:-]{2,159}$/),
});
export type JumpLink = z.infer<typeof JumpLinkSchema>;

export const PageSectionSchema = z.object({
  /** Heading text as rendered (empty string for the intro section). */
  heading: z.string(),
  /** Stable anchor: the heading element id, or "__intro" for pre-heading content. */
  anchor: z.string().min(1),
  /** 1 = intro (before first H2), 2 = H2, 3 = H3. */
  level: z.number().int().min(1).max(6),
  order: z.number().int().min(0),
  /** Section body as Markdown (excluding the heading line itself). */
  markdown: z.string(),
  jumpLinks: z.array(JumpLinkSchema).max(8).optional(),
});
export type PageSection = z.infer<typeof PageSectionSchema>;

export const InternalLinkSchema = z.object({
  /** Absolute, normalized URL (no hash, no trailing slash except root). */
  href: z.string(),
  text: z.string(),
  /** Section anchor the link lives in. */
  anchor: z.string().optional(),
});
export type InternalLink = z.infer<typeof InternalLinkSchema>;

export const ParsedPageSchema = z.object({
  url: z.string().url(),
  path: z.string(),
  pageType: PageTypeSchema,
  title: z.string(),
  h1: z.string(),
  metaDescription: z.string(),
  canonicalUrl: z.string(),
  publishedAt: z.string().nullable(),
  modifiedAt: z.string().nullable(),
  /** Full article/body Markdown (H1 + sections). */
  markdown: z.string(),
  sections: z.array(PageSectionSchema),
  internalLinks: z.array(InternalLinkSchema),
  externalLinks: z.array(z.string()),
  wordCount: z.number().int(),
  contentHash: z.string(),
  locked: z.boolean(),
  lockReason: z.string().nullable(),
  /** Section anchors locked within this page (pricing tables, legal, CTA blocks). */
  lockedSections: z.array(z.string()),
});
export type ParsedPage = z.infer<typeof ParsedPageSchema>;

/* ------------------------------------------------------------------ */
/* Brand profile & facts                                               */
/* ------------------------------------------------------------------ */

export const VoiceExcerptSchema = z.object({
  excerpt: z.string().min(1),
  sourceUrl: z.string().url(),
  trait: z.string(),
});

export const BrandProfileSchema = z.object({
  brandName: z.string(),
  domain: z.string(),
  positioning: z.string(),
  voice: z.object({
    toneDescriptors: z.array(z.string()),
    guidelines: z.array(z.string()),
    excerpts: z.array(VoiceExcerptSchema),
  }),
  icp: z.object({
    summary: z.string(),
    roles: z.array(z.string()),
    companyTypes: z.array(z.string()),
    painPoints: z.array(z.string()),
  }),
  allowedClaims: z.array(z.string()),
  bannedClaims: z.array(z.string()),
  competitorFraming: z.array(z.string()),
  competitors: z.array(z.string()),
  lockedPages: z.array(z.string()),
  lockedSections: z.array(z.object({ path: z.string(), anchor: z.string(), reason: z.string() })),
});
export type BrandProfile = z.infer<typeof BrandProfileSchema>;

export const BrandFactSchema = z.object({
  category: FactCategorySchema,
  statement: z.string().min(1),
  sourceUrl: z.string().url(),
  /** Must appear verbatim (whitespace-normalized) in the crawled source page text. */
  evidenceSnippet: z.string().min(1),
  confidence: z.number().min(0).max(1),
});
export type BrandFact = z.infer<typeof BrandFactSchema>;

/** A fact as stored (has id + verbatim verification flag). */
export const StoredBrandFactSchema = BrandFactSchema.extend({
  id: z.string(),
  verifiedVerbatim: z.boolean(),
});
export type StoredBrandFact = z.infer<typeof StoredBrandFactSchema>;

/* ------------------------------------------------------------------ */
/* AEO probing                                                         */
/* ------------------------------------------------------------------ */

export const AeoPromptSchema = z.object({
  text: z.string().min(10),
  intent: z.enum(["category_discovery", "comparison", "how_to", "problem_solution", "vendor_shortlist"]),
  topic: z.string(),
});
export type AeoPrompt = z.infer<typeof AeoPromptSchema>;

export const AeoProbeObservationSchema = z.object({
  brandMentioned: z.boolean(),
  mentionCount: z.number().int().min(0),
  /** Character offset of first brand mention, or null. */
  firstMentionOffset: z.number().int().nullable(),
  brandCited: z.boolean(),
  citedUrls: z.array(z.string()),
  citedDomains: z.array(z.string()),
  competitorsMentioned: z.array(z.string()),
});
export type AeoProbeObservation = z.infer<typeof AeoProbeObservationSchema>;

/** Aggregated multi-sample stability for one prompt × engine. */
export const AeoStabilitySchema = z.object({
  promptId: z.string(),
  engine: z.string(),
  runs: z.number().int(),
  mentions: z.number().int(),
  /** e.g. "2/3" */
  label: z.string(),
  mentionRate: z.number().min(0).max(1),
});
export type AeoStability = z.infer<typeof AeoStabilitySchema>;

/* ------------------------------------------------------------------ */
/* Surgical hunks                                                      */
/* ------------------------------------------------------------------ */

export const RefreshHunkSchema = z.object({
  sectionHeading: z.string(),
  anchor: z.string().min(1),
  changeType: ChangeTypeSchema,
  /** Verbatim slice of the section's current Markdown that this hunk replaces. */
  originalText: z.string(),
  proposedText: z.string().min(1),
  rationale: z.string().min(1),
  evidenceSignals: z.array(z.string()),
  citedUrls: z.array(z.string()),
  riskLevel: RiskLevelSchema,
});
export type RefreshHunk = z.infer<typeof RefreshHunkSchema>;

/** What the drafting LLM must return. */
export const DraftOutputSchema = z.object({
  summary: z.string(),
  targetQueries: z.array(z.string()),
  hunks: z.array(RefreshHunkSchema).max(8),
  /** Required when the evidence supports leaving the whole page unchanged. */
  noChangeReason: z.string().trim().min(20).max(600).nullish(),
}).superRefine((draft, ctx) => {
  if (!draft.hunks.length) {
    if (!draft.noChangeReason) ctx.addIssue({ code: "custom", path: ["noChangeReason"], message: "An empty draft requires a page-specific explanation." });
    if (draft.targetQueries.length) ctx.addIssue({ code: "custom", path: ["targetQueries"], message: "A no-change assessment cannot target new queries." });
  } else if (draft.noChangeReason) {
    ctx.addIssue({ code: "custom", path: ["noChangeReason"], message: "Provide either edits or a no-change assessment." });
  }
});
export type DraftOutput = z.infer<typeof DraftOutputSchema>;

/* ------------------------------------------------------------------ */
/* Deterministic invariants                                            */
/* ------------------------------------------------------------------ */

export const INVARIANT_IDS = [
  "internal_links_preserved",
  "url_canonical_unchanged",
  "locked_content_untouched",
  "diff_budget",
  "banned_claims",
  "structure_and_anchor_match",
] as const;
export const InvariantIdSchema = z.enum(INVARIANT_IDS);
export type InvariantId = z.infer<typeof InvariantIdSchema>;

export const InvariantCheckSchema = z.object({
  id: InvariantIdSchema,
  passed: z.boolean(),
  /** Human-readable explanation; lists offending hunks/links/phrases on failure. */
  details: z.string(),
  /** Indices (into the hunk array) of hunks that violated this invariant. */
  offendingHunks: z.array(z.number().int()),
});
export type InvariantCheck = z.infer<typeof InvariantCheckSchema>;

export const InvariantReportSchema = z.object({
  passed: z.boolean(),
  checks: z.array(InvariantCheckSchema),
  /** Fraction of the page body (chars) replaced by all hunks combined. */
  diffRatio: z.number(),
  /** Per-hunk pass/fail (true = hunk violated no invariant). */
  hunkPassed: z.array(z.boolean()),
});
export type InvariantReport = z.infer<typeof InvariantReportSchema>;

/* ------------------------------------------------------------------ */
/* Cannibalization                                                     */
/* ------------------------------------------------------------------ */

export const CannibalizationConflictSchema = z.object({
  /** The proposed heading / keyword that conflicts. */
  candidate: z.string(),
  competingUrl: z.string(),
  /** Which field of the competing page matched (title | h1 | slug | heading). */
  matchedField: z.enum(["title", "h1", "slug", "heading", "keyword"]),
  matchedText: z.string(),
  /** Trigram similarity 0..1 (pg_trgm compatible). */
  similarity: z.number(),
  /** Token (Jaccard) overlap 0..1 on normalized, stopword-stripped tokens. */
  tokenOverlap: z.number(),
  severity: z.enum(["warn", "block"]),
});
export type CannibalizationConflict = z.infer<typeof CannibalizationConflictSchema>;

/* ------------------------------------------------------------------ */
/* Claim verification                                                  */
/* ------------------------------------------------------------------ */

/** Claim as extracted + judged by the verifier LLM (before deterministic checks). */
export const LlmClaimJudgementSchema = z.object({
  hunkIndex: z.number().int().min(0),
  claim: z.string().min(1),
  claimType: ClaimTypeSchema,
  status: ClaimStatusSchema,
  /** Id of a Brand Fact supporting the claim, if any. */
  factId: z.string().nullable(),
  /** URL backing the claim (fact sourceUrl or one of the hunk's citedUrls). */
  sourceUrl: z.string().nullable(),
  /** Verbatim supporting snippet from the source. */
  evidenceSnippet: z.string().nullable(),
  reasoning: z.string(),
});
export type LlmClaimJudgement = z.infer<typeof LlmClaimJudgementSchema>;

export const ClaimVerifierOutputSchema = z.object({
  claims: z.array(LlmClaimJudgementSchema),
});
export type ClaimVerifierOutput = z.infer<typeof ClaimVerifierOutputSchema>;

/** Final claim verification after deterministic evidence checks. */
export const ClaimVerificationSchema = LlmClaimJudgementSchema.extend({
  /** True when the evidence snippet was found verbatim in the fact store / crawled source text. */
  evidenceVerbatim: z.boolean(),
  /** Set when deterministic checks changed the LLM's status (e.g. verified → needs_review). */
  downgradedFrom: ClaimStatusSchema.nullable(),
  /** "llm" for verifier-extracted claims, "deterministic" for uncovered numeric values, dates and wording that needs review. */
  origin: z.enum(["llm", "deterministic"]),
});
export type ClaimVerification = z.infer<typeof ClaimVerificationSchema>;

/* ------------------------------------------------------------------ */
/* LLM-as-judge rubric                                                 */
/* ------------------------------------------------------------------ */

export const RUBRIC_DIMENSIONS = [
  "factual_grounding",
  "surgical_scope",
  "seo_aeo_value",
  "brand_voice_fidelity",
  "intent_preservation",
  "readability_structure",
] as const;
export const RubricDimensionSchema = z.enum(RUBRIC_DIMENSIONS);
export type RubricDimension = z.infer<typeof RubricDimensionSchema>;

export const RubricScoreSchema = z.object({
  dimension: RubricDimensionSchema,
  score: z.number().int().min(1).max(5),
  justification: z.string(),
});

export const HunkVerdictSchema = z.object({
  hunkIndex: z.number().int().min(0),
  verdict: z.enum(["accept", "revise", "reject"]),
  /** When not "accept": the most fitting reviewer reason code. */
  reasonCode: RejectionReasonSchema.nullable(),
  note: z.string(),
});

export const JudgeOutputSchema = z.object({
  scores: z.array(RubricScoreSchema).length(RUBRIC_DIMENSIONS.length),
  hunkVerdicts: z.array(HunkVerdictSchema),
  failureModes: z.array(z.string()),
  critique: z.string(),
});
export type JudgeOutput = z.infer<typeof JudgeOutputSchema>;

export const EvalResultSchema = z.object({
  judge: JudgeOutputSchema,
  overallScore: z.number(),
  deterministicPassed: z.boolean(),
  ungroundedClaims: z.number().int(),
  needsReviewClaims: z.number().int(),
  passed: z.boolean(),
  /** Why the eval failed (empty when passed). */
  gateReasons: z.array(z.string()),
});
export type EvalResult = z.infer<typeof EvalResultSchema>;

/* ------------------------------------------------------------------ */
/* Prioritization                                                      */
/* ------------------------------------------------------------------ */

export const PriorityBreakdownSchema = z.object({
  /** Persist the sources used to rank this page. Older runs predate these fields. */
  aeoBatchId: z.uuid().nullable().optional(),
  gscSource: GscSourceSchema.optional(),
  gscDecay: z.number(),
  declineMetric: z.enum(["clicks", "adjusted_ctr"]).optional(),
  strikingDistance: z.number(),
  aeoGap: z.number(),
  staleness: z.number(),
  total: z.number(),
  matchedAeoPrompts: z.array(z.object({ promptId: z.string(), text: z.string(), relevance: z.number(), mentionRate: z.number() })),
  strikingQueries: z.array(z.object({ query: z.string(), position: z.number(), impressions: z.number() })),
  excluded: z.boolean(),
  exclusionReasons: z.array(z.string()),
});
export type PriorityBreakdown = z.infer<typeof PriorityBreakdownSchema>;
