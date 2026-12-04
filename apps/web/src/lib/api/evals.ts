/**
 * Evals: golden set, negative controls, eval cases, suite runs, the on-demand runner and the M1 round comparison
 * (apps/api/src/routes/evals.ts). Response types live in ./types/evals.ts.
 */
import { get, post } from "./http";
import type {
  EvalCaseList,
  EvalCaseQuery,
  EvalRunsQuery,
  EvalSuiteRun,
  EvalSuiteRunList,
  EvalSuiteRunResult,
  GoldenView,
  NegativeControlsView,
  RoundComparison,
  RunEvalsBody,
} from "./types/evals";

export type * from "./types/evals";

export const getGolden = (ws: string, signal?: AbortSignal) => get<GoldenView>(`/workspaces/${ws}/evals/golden`, undefined, signal);

export const getNegativeControls = (ws: string, signal?: AbortSignal) =>
  get<NegativeControlsView>(`/workspaces/${ws}/evals/negative-controls`, undefined, signal);

/** Newest first. */
export const listEvalCases = (ws: string, q: EvalCaseQuery = {}, signal?: AbortSignal) =>
  get<EvalCaseList>(`/workspaces/${ws}/evals/cases`, { kind: q.kind, limit: q.limit, offset: q.offset }, signal);

/** Newest first; items carry `results` only with includeResults. */
export const listEvalRuns = (ws: string, q: EvalRunsQuery = {}, signal?: AbortSignal) =>
  get<EvalSuiteRunList>(`/workspaces/${ws}/evals/runs`, { includeResults: q.includeResults, limit: q.limit, offset: q.offset }, signal);

export const getEvalRun = (ws: string, id: string, signal?: AbortSignal) =>
  get<EvalSuiteRun>(`/workspaces/${ws}/evals/runs/${id}`, undefined, signal);

/** Synchronous (200 with the persisted result). `judge` spends real LLM budget; 503 `llm_unavailable` without a provider. */
export const runEvals = (ws: string, body: RunEvalsBody = {}) => post<EvalSuiteRunResult>(`/workspaces/${ws}/evals/run`, body);

/** Not workspace-scoped: the committed evals/rounds snapshots. */
export const getRounds = (signal?: AbortSignal) => get<RoundComparison>("/evals/rounds", undefined, signal);
