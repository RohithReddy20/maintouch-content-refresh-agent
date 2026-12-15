/**
 * Approval Inbox shapes: run list / detail / steps / publications (apps/api/src/api/queries/runs.ts), the review
 * actions (src/feedback/review.ts), publish / rollback / preview (src/publish/service.ts, src/worker/engine.ts).
 * Type-only; see ./common.ts for the timestamp convention.
 */
import type {
  CannibalizationConflict,
  ChangeType,
  ClaimStatus,
  ClaimType,
  DraftInputs,
  FactCategory,
  EvidenceContext,
  HunkReviewStatus,
  InvariantReport,
  JudgeOutput,
  LocateError,
  PageType,
  PriorityBreakdown,
  RefreshHunk,
  RejectionReason,
  RiskLevel,
  RunState,
  StepStatus,
} from "@maintouch/shared";
import type { CmsAdapterType } from "./adapter";
import type { ProposedRuleRecord } from "./brand";
import type { ClaimCounts, CooldownStatus, Paginated, PageVersion, Publication, RunTrigger } from "./common";
import type { RegressionCaseRecord } from "./evals";

/* ------------------------------------------------------------------ */
/* Run list                                                            */
/* ------------------------------------------------------------------ */

export interface RunHunkCounts {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  edited: number;
  /** Hunks whose stored drafting-time invariant check failed. */
  invariantFailures: number;
  /** Clean-approvable hunks per the shared gate; null unless the run is awaiting_approval. */
  approvalEligible: number | null;
  /** Hunks the LLM judge marked "reject". */
  judgeRejects: number;
}

export interface RunListItem {
  delivery?: Pick<Publication, "status" | "adapterType" | "payload"> | null;
  id: string;
  state: RunState;
  trigger: RunTrigger;
  priorityScore: number | null;
  autoApprovable: boolean | null;
  cooldownOverride: boolean;
  /** refresh_runs.total_cost_usd as recorded by the pipeline (prefer `costUsd`, the ledger sum). */
  totalCostUsd: number;
  error: string | null;
  noChangeReason: string | null;
  /** Reviewer note when the whole run was rejected. */
  reviewNote: string | null;
  reviewedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  page: { id: string; url: string; path: string; title: string };
  hunks: RunHunkCounts;
  claims: ClaimCounts;
  /** Latest eval of the run. */
  eval: { id: string; overallScore: number; passed: boolean; gateReasons: string[] } | null;
  /** LLM cost-ledger sum for the run (falls back to totalCostUsd when the ledger is empty). */
  costUsd: number;
  costIsEstimate: boolean;
}

export type RunList = Paginated<RunListItem>;

export interface ListRunsQuery {
  q?: string;
  /** One state or several (sent as a comma-separated list). */
  state?: RunState | readonly RunState[];
  trigger?: RunTrigger;
  pageId?: string;
  ids?: readonly string[];
  /** Default 50, max 200. */
  limit?: number;
  offset?: number;
}

/* ------------------------------------------------------------------ */
/* Run detail                                                          */
/* ------------------------------------------------------------------ */

export interface RunRecord {
  id: string;
  workspaceId: string;
  pageId: string;
  state: RunState;
  trigger: RunTrigger;
  /** Brand profile version the run was drafted with (pinned). */
  brandProfileId: string | null;
  /** Content hash of the page snapshot the hunks were drafted against. */
  baseContentHash: string | null;
  /** Hash of the (accepted) hunk set; part of the publish idempotency key. */
  revisionHash: string | null;
  llmProvider: string | null;
  draftModel: string | null;
  autoApprovable: boolean | null;
  cooldownOverride: boolean;
  /** Adapter chosen when the run entered `publishing`. */
  publishAdapter: CmsAdapterType | null;
  reviewNote: string | null;
  reviewedAt: string | null;
  totalCostUsd: number;
  error: string | null;
  noChangeReason: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunPage {
  /** A current refresh on the same page, checked for failed and unchanged assessments. */
  activeRunId?: string | null;
  latestFetchFailure?: { at: string; status: number | null } | null;
  id: string;
  url: string;
  path: string;
  title: string;
  h1: string;
  pageType: PageType;
  wordCount: number;
  contentHash: string;
  /** The stored page changed after the run drafted against baseContentHash (publish will refuse: stale snapshot). */
  snapshotChangedSinceRun: boolean;
  locked: boolean;
  lastCrawledAt: string | null;
  cooldown: CooldownStatus;
}

/** A link a hunk adds, checked against the crawl (drafting step output). */
export interface LinkAuditEntry {
  hunkIndex: number;
  href: string;
  internal: boolean;
  /** Internal links only: whether the target was crawled; null for external links. */
  crawled: boolean | null;
}

/** shared `diffStats()`: how much of the page body the hunk set replaces. */
export interface DiffStats {
  bodyChars: number;
  replacedChars: number;
  insertedChars: number;
  /** (replaced + inserted) / bodyChars; compared to the workspace diffBudget. */
  ratio: number;
}

/** The drafter's one repair pass (src/refresh/drafter.ts RepairRecord). */
export interface RepairRecord {
  attempted: boolean;
  /** Hunks sent for repair, the errors that triggered it and the pre-repair hunk. */
  items: { hunkIndex: number; errors: string[]; before: RefreshHunk }[];
  /** Indices replaced by the repair output. */
  replaced: number[];
  /** Repair entries returned for indices that were not requested. */
  ignored: number[];
  /** Provider / engine / model / usage of the repair call. */
  llm: unknown;
  error: string | null;
}

/** What the inbox shows from the persisted drafting-step output. */
export interface DraftView {
  inputs?: DraftInputs | null;
  promptVersion: string | null;
  summary: string | null;
  targetQueries: string[];
  cannibalization: {
    hunksWithConflicts: number;
    conflicts: CannibalizationConflict[];
    /** This draft's target queries vs every other crawled page. */
    targetQueryConflicts: CannibalizationConflict[];
  };
  linkAudit: LinkAuditEntry[];
  diffStats: DiffStats | null;
  invariantReports: { initial: InvariantReport | null; final: InvariantReport | null };
  locateErrors: { initial: LocateError[]; final: LocateError[] };
  repair: RepairRecord | null;
}

export interface ClaimFact {
  id: string;
  statement: string;
  category: FactCategory | null;
  sourceUrl: string | null;
  evidenceSnippet: string | null;
  verifiedVerbatim: boolean | null;
}

export interface ClaimView {
  id: string;
  claim: string;
  claimType: ClaimType;
  status: ClaimStatus;
  /** Supporting Brand Fact, if any (details in `fact`). */
  factId: string | null;
  /** Claim's own source URL, else the fact's. */
  sourceUrl: string | null;
  evidenceSnippet: string | null;
  /** Latest saved crawl of the exact source URL in this workspace, when known. */
  sourceCrawledAt?: string | null;
  sourceFailure?: { at: string | null; status: number | null } | null;
  /** Neighbors from a unique match on the saved page, for inspection only. */
  context?: EvidenceContext | null;
  /** The evidence snippet was found verbatim in the fact store / crawled source. */
  evidenceVerbatim: boolean;
  /** Set when deterministic checks changed the LLM's status (e.g. verified → needs_review). */
  downgradedFrom: ClaimStatus | null;
  /** "deterministic" = an uncovered figure, date or wording issue raised by a local check. */
  origin: "llm" | "deterministic";
  reasoning: string;
  verifierModel: string;
  fact: ClaimFact | null;
}

export type JudgeVerdict = "accept" | "revise" | "reject";

export interface HunkJudgeVerdict {
  verdict: JudgeVerdict;
  /** The judge's reason code when not "accept". */
  reasonCode: RejectionReason | null;
  note: string;
}

/** Diff of the section(s) one hunk changes, or why it no longer applies to the stored page. */
export type HunkSectionDiff =
  | { diff: string; sectionAnchor: string; applyError: null }
  | { diff: null; sectionAnchor: null; applyError: LocateError | null };

export interface ApprovalEligibility {
  retiredFact?: boolean;
  /** Clean-approvable: all invariants pass (live re-check), no unresolved claims, explicit judge acceptance. */
  eligible: boolean;
  /** Why not eligible (empty iff eligible). */
  reasons: string[];
  /** Review flags: "judge_revise", "needs_review_claims:<n>". */
  warnings: string[];
}

export interface ReviewConfirmation {
  fingerprint: string;
  reason: string;
}

export interface HunkView {
  reviewVersion?: number;
  exception?: {
    fingerprint: string;
    required: boolean;
    concerns: { text: string; reason: string; quote: string | null; sourceUrl: string | null }[];
    receipt: { reason: string; at: string; current: boolean } | null;
  } | null;
  id: string;
  ordinal: number;
  /** Index into the judge's hunkVerdicts / invariant reports. */
  hunkIndex: number;
  sectionHeading: string;
  anchor: string;
  changeType: ChangeType;
  originalText: string;
  proposedText: string;
  /** Saved wording. "edited" awaits sign-off and "approved" includes signed-off edits. */
  editedText: string | null;
  /** editedText when edited, else proposedText: what would ship. */
  effectiveText: string;
  rationale: string;
  evidenceSignals: string[];
  citedUrls: string[];
  riskLevel: RiskLevel;
  invariantsPassed: boolean;
  /** Invariant ids failed at drafting time. */
  invariantViolations: string[];
  cannibalization: CannibalizationConflict[];
  reviewStatus: HunkReviewStatus;
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  claims: ClaimView[];
  claimSummary: ClaimCounts;
  judgeVerdict: HunkJudgeVerdict | null;
  linkAudit: LinkAuditEntry[];
  /** Unified diff originalText → effectiveText. */
  textDiff: string;
  section: HunkSectionDiff;
  approvalEligibility: ApprovalEligibility;
  createdAt: string;
}

export interface PageDiff {
  /** Draft changes while reviewing, approved changes only once delivery starts. */
  diff: string;
  includedHunkIds: string[];
  appliedHunkIds: string[];
  applyErrors: (LocateError & { hunkId: string | null })[];
}

export interface RunEval {
  id: string;
  judgeModel: string;
  rubricVersion: string;
  overallScore: number;
  scores: JudgeOutput["scores"];
  hunkVerdicts: JudgeOutput["hunkVerdicts"];
  failureModes: string[];
  critique: string;
  deterministicPassed: boolean;
  invariantReport: InvariantReport;
  claimSummary: ClaimCounts;
  passed: boolean;
  gateReasons: string[];
  costUsd: number;
  createdAt: string;
}

export interface ApprovalSummary {
  policy: string;
  /** "feedback.runApprovalEligibility": the same function bulk-approve uses. */
  source: string;
  /** Set when the live re-check could not run (every hunk is then reported ineligible). */
  error: string | null;
  eligibleHunkIds: string[];
  /** Pending AND eligible: exactly what bulk-approve without override would approve. */
  bulkApprovableHunkIds: string[];
  eligible: number;
  blocked: number;
  pending: number;
}

export interface RunStep {
  id: string;
  step: RunState;
  status: StepStatus;
  attempt: number;
  error: string | null;
  costUsd: number;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface CostByPurpose {
  purpose: string;
  calls: number;
  costUsd: number;
  costIsEstimate: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Summed latency of the calls. */
  latencyMs: number;
  models: string[];
}

export interface RunCost {
  totalUsd: number;
  costIsEstimate: boolean;
  byPurpose: CostByPurpose[];
}

interface SearchPeriod {
  clicks: number;
  impressions: number;
  from: string;
  through: string;
}

export interface RunDetail {
  newSearchComparison?: { prior: SearchPeriod; recent: SearchPeriod } | null;
  offerReview?: {
    decision: "valid" | "expired" | "unresolved" | "unreviewed" | "unavailable";
    offers: string[];
  } | null;
  run: RunRecord;
  page: RunPage;
  priority: { score: number | null; breakdown: PriorityBreakdown | null };
  draft: DraftView;
  hunks: HunkView[];
  pageDiff: PageDiff;
  claimSummary: ClaimCounts;
  eval: RunEval | null;
  approval: ApprovalSummary;
  steps: RunStep[];
  /** Newest first. */
  publications: Publication[];
  /** The page's version history, newest first. */
  versions: PageVersion[];
  cost: RunCost;
}

/* ------------------------------------------------------------------ */
/* Steps + publications                                                */
/* ------------------------------------------------------------------ */

export interface RunStepDetail extends RunStep {
  input: unknown;
  output: unknown;
}

export interface RunSteps {
  runId: string;
  state: RunState;
  draftInputs: DraftInputs | null;
  steps: RunStepDetail[];
}

export interface RunPublications {
  runId: string;
  /** Newest first. */
  items: Publication[];
}

/* ------------------------------------------------------------------ */
/* Review actions                                                      */
/* ------------------------------------------------------------------ */

export type ReviewAction = "approve" | "edit" | "reject";

export interface ReviewHunkBody {
  reviewVersion?: number;
  action: ReviewAction;
  confirmation?: ReviewConfirmation;
  /** Required for edits and to approve the exact replacement text. */
  editedText?: string;
  /** Required for "reject". */
  reason?: RejectionReason;
  note?: string;
}

/** A refresh_hunks row as the review endpoint returns it. */
export interface HunkRecord {
  reviewVersion: number;
  id: string;
  refreshRunId: string;
  pageId: string;
  ordinal: number;
  sectionHeading: string;
  anchor: string;
  changeType: ChangeType;
  originalText: string;
  proposedText: string;
  rationale: string;
  evidenceSignals: string[];
  citedUrls: string[];
  riskLevel: RiskLevel;
  invariantsPassed: boolean;
  invariantViolations: string[];
  cannibalization: CannibalizationConflict[];
  reviewStatus: HunkReviewStatus;
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  editedText: string | null;
  createdAt: string;
}

/** A number / percent / currency an edit introduces that nothing grounds (the edit is saved anyway). */
export interface EditWarning {
  kind: "ungrounded_number";
  sentence: string;
  detail: string;
}

export interface ReviewHunkResult {
  hunk: HunkRecord;
  /** edit only: invariants of the edited hunk in page context. */
  invariantReport?: InvariantReport;
  /** edit only. */
  warnings?: EditWarning[];
  /** reject only: the proposed Brand Profile rule. */
  rule?: ProposedRuleRecord;
  /** reject only: the regression eval case. */
  evalCase?: RegressionCaseRecord;
}

export interface HunkRefusal {
  hunkId: string;
  reasons: string[];
}

export interface BulkApproveResult {
  runId: string;
  override: boolean;
  /** Approved hunk ids, in ordinal order. */
  approved: string[];
  refused: HunkRefusal[];
  /** Approved only because override was true, with the gate reasons that were overridden. */
  overridden: HunkRefusal[];
}

export interface RejectRunResult {
  runId: string;
  state: "rejected";
  rule: ProposedRuleRecord;
  evalCase: RegressionCaseRecord;
  /** Hunks that were pending and are now rejected. */
  rejectedHunkIds: string[];
}

/* ------------------------------------------------------------------ */
/* Publish / rollback / preview                                        */
/* ------------------------------------------------------------------ */

/** POST /runs/:runId/publish (202 when queued now, 200 with alreadyPublished: true on a repeat). */
export interface PublishResult {
  runId: string;
  /** Advance job that will run the publish step (null when one was already queued or nothing is left to do). */
  jobId: string | null;
  /** `runId:revisionHash:adapterType` of the publication (null when unknown). */
  idempotencyKey: string | null;
  state: RunState;
  /** A publish had already been requested (state publishing / published): nothing new was started. */
  alreadyPublished: boolean;
}

export interface RollbackResult {
  publicationId: string;
  runId: string;
  idempotencyKey: string;
  adapterType: CmsAdapterType;
  status: "rolled_back";
  /** Revert commit SHA / revert PR URL / rollback delivery id. */
  rollbackRef: string | null;
  /** It was already rolled back; the adapter was not called again. */
  duplicate: boolean;
  /** page_versions.version of the "rollback" snapshot (null when unknown for a duplicate). */
  rollbackVersion: number | null;
  /** The publication after the rollback. */
  publication: Publication | null;
}

/** GET /runs/:runId/preview: what the adapter would publish (no CMS side effects). */
export interface PreviewResult {
  previewToken?: string;
  resolvedBranch?: string;
  adapterType: CmsAdapterType;
  /** e.g. "local" / "remote" (github_pr), "signed_webhook" (webhook). */
  mode: string;
  /** Where it would land: file path / repo / webhook URL. */
  target: string;
  diff: string;
  /** Full rendered document after the effective hunks. */
  after: string;
  revisionHash: string;
  idempotencyKey: string;
  /** Publish preconditions hold (no problems). */
  ok: boolean;
  problems: string[];
  /** Non-blocking: page-level invariant issues no hunk introduced. */
  warnings: string[];
  unfinished: { id: string; position: number; heading: string; status: "pending" | "edited"; text: string }[];
  rejected: number;
  /** Approved edits, including any reviewer-signed wording. */
  approved: number;
  pending: number;
}
