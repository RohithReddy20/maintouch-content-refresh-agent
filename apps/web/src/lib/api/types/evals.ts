/**
 * Evals shapes: golden set, negative controls, eval cases, eval suite runs (apps/api/src/api/queries/evals.ts,
 * src/evals/{runner,negative-controls,rounds}.ts, src/feedback/regression.ts). Type-only; see ./common.ts for timestamps.
 */
import type {
  ChangeType,
  ClaimVerification,
  InvariantId,
  RejectionReason,
  RiskLevel,
  RubricDimension,
  RunState,
} from "@maintouch/shared";
import type { ClaimCounts, Paginated } from "./common";

/* ------------------------------------------------------------------ */
/* Eval cases                                                          */
/* ------------------------------------------------------------------ */

export type EvalCaseKind = "golden" | "regression";
export type EvalCaseSource = "m1_golden" | "rejection";

/** Input of a golden case (written when an m1_eval run is evaluated). */
export interface GoldenCaseInput {
  pageUrl: string;
  baseContentHash: string;
  sectionsTouched: string[];
  hunkCount: number;
  revisionHash: string | null;
  promptVersion: string;
}

export interface GoldenCaseExpectation {
  invariantsMustPass: boolean;
  maxUngroundedClaims: number;
  minOverallScore: number;
  minDimensionScore: number;
  rubricVersion: string;
}

/** Input of a regression case: the rejected hunk, replayable on its own. */
export interface RegressionCaseInput {
  /** "run" = the whole draft was rejected and this is its most representative hunk. */
  scope: "hunk" | "run";
  runId: string;
  hunkId: string;
  pageUrl: string;
  pagePath: string;
  anchor: string;
  sectionHeading: string;
  changeType: ChangeType;
  originalText: string;
  proposedText: string;
  rationale: string;
  citedUrls: string[];
  riskLevel: RiskLevel;
  claims: ClaimVerification[];
  note: string | null;
}

export interface RegressionCaseExpectation {
  verdict: "reject";
  reasonCode: RejectionReason;
  ruleId: string;
  /** Invariant that enforces the rule once accepted (null = only the judge / drafter can catch a repeat). */
  deterministicCheck: InvariantId | null;
  forbiddenSubstrings: string[];
}

export interface GoldenCasePayload {
  kind: "golden";
  source: "m1_golden";
  input: GoldenCaseInput;
  expectation: GoldenCaseExpectation;
}

export interface RegressionCasePayload {
  kind: "regression";
  source: "rejection";
  input: RegressionCaseInput;
  expectation: RegressionCaseExpectation;
}

interface EvalCaseCommon {
  id: string;
  name: string;
  pageId: string | null;
  refreshRunId: string | null;
  hunkId: string | null;
  createdAt: string;
}

/** GET /workspaces/:ws/evals/cases item, discriminated by `kind`. */
export type EvalCase = EvalCaseCommon & { pageUrl: string | null } & (GoldenCasePayload | RegressionCasePayload);

export type EvalCaseList = Paginated<EvalCase>;

/** An eval_cases row as the review endpoints return it. */
export type EvalCaseRecord = EvalCaseCommon & { workspaceId: string } & (GoldenCasePayload | RegressionCasePayload);
export type RegressionCaseRecord = EvalCaseCommon & { workspaceId: string } & RegressionCasePayload;

export interface EvalCaseQuery {
  kind?: EvalCaseKind;
  /** Default 100, max 500. */
  limit?: number;
  offset?: number;
}

/* ------------------------------------------------------------------ */
/* Golden set                                                          */
/* ------------------------------------------------------------------ */

export interface GoldenRunSummary {
  runId: string;
  /** The run's state now (null if it no longer exists). */
  currentState: RunState | null;
  page: { url: string; path: string; title: string };
  priorityScore: number | null;
  hunks: number;
  hunksPassingInvariants: number;
  claimSummary: ClaimCounts;
  eval: {
    overallScore: number;
    passed: boolean;
    gateReasons: string[];
    scores: { dimension: RubricDimension; score: number }[];
    verdicts: { accept: number; revise: number; reject: number };
    failureModes: string[];
    judgeModel: string;
  } | null;
  invariants: { initialPassed: boolean | null; finalPassed: boolean | null; diffRatio: number | null };
  costUsd: number;
}

export interface GoldenCaseItem {
  id: string;
  name: string;
  source: EvalCaseSource;
  pageId: string | null;
  pageUrl: string | null;
  refreshRunId: string | null;
  input: GoldenCaseInput;
  expectation: GoldenCaseExpectation;
  createdAt: string;
  latestEval: { id: string; overallScore: number; passed: boolean; gateReasons: string[]; createdAt: string } | null;
}

/** GET /workspaces/:ws/evals/golden: evals/golden-set.json (this workspace's runs only) + golden eval cases. */
export interface GoldenView {
  /** null when evals/golden-set.json is missing. */
  file: {
    path: string;
    generatedAt: string;
    promptVersion: string;
    rubricVersion: string;
    provider: string;
    engines: string[];
    runCount: number;
    /** Runs of the file that belong to this workspace. */
    matchedRuns: number;
  } | null;
  runs: GoldenRunSummary[];
  cases: GoldenCaseItem[];
}

/* ------------------------------------------------------------------ */
/* Negative controls                                                   */
/* ------------------------------------------------------------------ */

export interface ControlResult {
  /** Corruption applied, e.g. "drop_internal_link"; "baseline_unmodified" = the real draft. */
  control: string;
  gate: InvariantId | "claim_gate";
  /** Page path + hunk ordinal the corruption was applied to. */
  target: string;
  detected: boolean;
  evidence: string;
}

export interface NegativeControlSummary {
  generatedAt: string;
  pages: string[];
  controls: ControlResult[];
  byControl: Record<string, { attempts: number; detected: number; rate: number }>;
  overall: { attempts: number; detected: number; rate: number };
  /** Real, unmodified drafts that already fail an invariant (blocked by the pipeline too). */
  baselineRealViolations: number;
}

/** GET /workspaces/:ws/evals/negative-controls */
export interface NegativeControlsView {
  /** evals/negative-controls.json; null when missing. */
  file: (NegativeControlSummary & { path: string; matchesWorkspace: boolean }) | null;
  latestSuiteRun: EvalSuiteRun | null;
}

/* ------------------------------------------------------------------ */
/* Eval suite runs                                                     */
/* ------------------------------------------------------------------ */

export type EvalSuite = "invariants" | "negative_controls" | "regressions" | "golden" | "judge";
export type EvalSuiteTrigger = "api" | "schedule" | "test";

export interface SuiteSummary {
  passed: boolean;
  /** Why the suite did not run. */
  skipped?: string;
  /** Suite-specific metrics (attempts, detected, rate, caught, …). */
  [metric: string]: unknown;
}

export interface InvariantHunkResult {
  hunkId: string;
  ordinal: number;
  reviewStatus: string;
  /** refresh_hunks.invariants_passed at drafting time. */
  storedPassed: boolean;
  /** Re-checked now with the current profile. */
  passed: boolean;
  failedChecks: InvariantId[];
}

export interface InvariantRunResult {
  runId: string;
  pageUrl: string;
  state: string;
  hunks: InvariantHunkResult[];
  /** False when a shipping / shipped hunk violates a current guardrail. */
  passed: boolean;
  error?: string;
}

export type RegressionStatus = "caught_deterministically" | "needs_judge" | "not_caught";

export interface RegressionCaseResult {
  caseId: string;
  name: string;
  reasonCode: RejectionReason | null;
  ruleId: string | null;
  ruleStatus: "pending" | "accepted" | "dismissed" | "missing";
  status: RegressionStatus | "error";
  expectedCheck: InvariantId | null;
  failedChecks: InvariantId[];
  /** The subset that counts as a deterministic catch. */
  caughtBy: InvariantId[];
  profileVersion: number | null;
  detail: string;
}

export interface GoldenCaseResult {
  caseId: string;
  name: string;
  runId: string | null;
  pageUrl: string | null;
  status: "ok" | "error";
  invariantsPassed: boolean;
  failedChecks: InvariantId[];
  ungroundedClaims: number;
  overallScore: number | null;
  judgeRejects: number;
  /** eval_runs.passed as recorded. */
  storedPassed: boolean | null;
  /** The eval gate recomputed now. */
  gatePassed: boolean | null;
  gateReasons: string[];
  meetsExpectation: boolean;
  change: "unchanged" | "tightened" | "loosened" | "n/a";
  detail: string;
}

export interface JudgeCaseResult {
  caseId: string;
  name: string;
  status: "judged" | "skipped" | "error";
  verdict: "accept" | "revise" | "reject" | null;
  reasonCode: string | null;
  caught: boolean;
  costUsd: number;
  detail: string;
}

export interface EvalSuiteResults {
  invariants?: InvariantRunResult[];
  negative_controls?: NegativeControlSummary;
  regressions?: RegressionCaseResult[];
  golden?: GoldenCaseResult[];
  judge?: JudgeCaseResult[];
}

/** An eval_suite_runs row (GET /workspaces/:ws/evals/runs/:id). */
export interface EvalSuiteRun {
  id: string;
  workspaceId: string;
  trigger: EvalSuiteTrigger;
  suites: EvalSuite[];
  passed: boolean;
  summary: Partial<Record<EvalSuite, SuiteSummary>>;
  results: EvalSuiteResults;
  costUsd: number;
  durationMs: number;
  createdAt: string;
}

/** GET /workspaces/:ws/evals/runs item; `results` only with includeResults. */
export interface EvalSuiteRunItem {
  id: string;
  trigger: EvalSuiteTrigger;
  suites: EvalSuite[];
  passed: boolean;
  summary: Partial<Record<EvalSuite, SuiteSummary>>;
  results?: EvalSuiteResults;
  costUsd: number;
  durationMs: number;
  createdAt: string;
}

export type EvalSuiteRunList = Paginated<EvalSuiteRunItem>;

export interface EvalRunsQuery {
  includeResults?: boolean;
  /** Default 20, max 100. */
  limit?: number;
  offset?: number;
}

export interface RunEvalsBody {
  /** Default: every deterministic suite. */
  suites?: EvalSuite[];
  /** Runs for invariants / negative_controls (default: latest awaiting_approval / published run per page). */
  runIds?: string[];
  /** Also re-judge uncaught regression cases with the LLM (real spend). */
  judge?: boolean;
}

/** POST /workspaces/:ws/evals/run (synchronous). */
export interface EvalSuiteRunResult extends EvalSuiteRun {
  /** Runs the invariants / negative_controls suites used. */
  runIds: string[];
}

/* ------------------------------------------------------------------ */
/* Round comparison                                                    */
/* ------------------------------------------------------------------ */

export interface RoundRate {
  passed: number;
  total: number;
  rate: number | null;
}

export interface RoundHeadline {
  /** "round-1", … */
  round: string;
  index: number;
  generatedAt: string | null;
  promptVersion: string | null;
  rubricVersion: string | null;
  runIds: string[];
  runs: { total: number; evalPassed: number; autoApprovable: number };
  hunks: { total: number; perRunMean: number | null; byChangeType: Record<string, number> };
  invariants: {
    /** Hunks passing all 6 invariants. */
    hunkPassRate: RoundRate;
    byCheck: Record<InvariantId, RoundRate>;
    runPassRate: RoundRate;
    diffRatioMax: number | null;
  };
  claims: { total: number; verified: number; needs_review: number; ungrounded: number; downgrades: number };
  judge: {
    accept: number;
    revise: number;
    reject: number;
    reasonCodes: Record<string, number>;
    topFailureModes: { tag: string; count: number }[];
  };
  meanScore: number | null;
  perDimensionMean: Record<RubricDimension, number | null>;
  pages: { passed: number; total: number };
  perPage: { url: string; overallScore: number | null; passed: boolean; gateReasons: string[] }[];
  cost: { refreshUsd: number | null; perPageUsd: number | null; byPurpose: Record<string, number> };
  negativeControls: { attempts: number; detected: number; rate: number | null; baselineRealViolations: number } | null;
}

export interface RoundDelta {
  from: string;
  to: string;
  hunks: number;
  hunkPassRate: number | null;
  claims: { verified: number; needs_review: number; ungrounded: number };
  judge: { accept: number; revise: number; reject: number };
  meanScore: number | null;
  pagesPassed: number;
  refreshCostUsd: number | null;
  negativeControlRate: number | null;
  /** Pages present in both rounds. */
  perPage: { url: string; from: number | null; to: number | null; delta: number | null }[];
}

/** GET /evals/rounds: committed M1 eval snapshots, round over round. */
export interface RoundComparison {
  evalsDir: string;
  rounds: RoundHeadline[];
  /** Consecutive pairs (round i → i+1). */
  deltas: RoundDelta[];
  caveats: string[];
}
