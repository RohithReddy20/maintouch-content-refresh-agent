/**
 * Data behind the Evals view. One instance per mounted view (the shell re-mounts views per workspace). The effects
 * that call `load()` live in EvalsView.svelte; this class owns the resources and what is derived from them.
 */
import {
  getEvalRun,
  getGolden,
  getNegativeControls,
  getRounds,
  getRun,
  listEvalCases,
  listEvalRuns,
  type ClaimCounts,
  type EvalSuite,
  type EvalSuiteRun,
} from "$lib/api";
import { resource } from "$lib/resource.svelte";
import { latestRunWith } from "./evals";

type CaseSuite = Extract<EvalSuite, "regressions" | "golden" | "judge">;
const CASE_SUITES: readonly CaseSuite[] = ["regressions", "golden", "judge"];

export class EvalsData {
  readonly ws: string;

  /** Committed round snapshots (not workspace-scoped). */
  rounds = resource((signal) => getRounds(signal));

  /**
   * Per round: page URL → claim counts. The rounds payload has no per-page claim counts, so they are read from each
   * round's runs (GET /runs/:id claimSummary). A run that no longer exists is skipped.
   */
  roundClaims = resource(async (signal) => {
    const runIds = (this.rounds.data?.rounds ?? []).map((r) => [...r.runIds]);
    return Promise.all(
      runIds.map(async (ids) => {
        const settled = await Promise.allSettled(ids.map((id) => getRun(id, signal)));
        return new Map<string, ClaimCounts>(settled.flatMap((s) => (s.status === "fulfilled" ? [[s.value.page.url, s.value.claimSummary] as const] : [])));
      }),
    );
  });

  negativeControls = resource((signal) => getNegativeControls(this.ws, signal));
  golden = resource((signal) => getGolden(this.ws, signal));
  /** Golden and regression cases together, so both counts are known; the view filters by kind. */
  cases = resource((signal) => listEvalCases(this.ws, { limit: 500 }, signal));
  /** Recent suite runs, newest first (summaries only). */
  suiteRuns = resource((signal) => listEvalRuns(this.ws, {}, signal));

  /** The newest suite run that ran each case-bearing suite. */
  latestIds = $derived.by(() => {
    const items = this.suiteRuns.data?.items ?? [];
    return Object.fromEntries(CASE_SUITES.map((s) => [s, latestRunWith(items, s)])) as Record<CaseSuite, string | null>;
  });

  /** Stable key so a refetch of the run list does not refetch unchanged results. */
  #latestKey = $derived([...new Set(Object.values(this.latestIds).filter((id): id is string => id !== null))].sort().join(","));

  /** Full results of those runs, by suite-run id: each case's latest result comes from here. */
  latestRuns = resource(async (signal) => {
    const ids = this.#latestKey ? this.#latestKey.split(",") : [];
    const runs = await Promise.all(ids.map((id) => getEvalRun(this.ws, id, signal)));
    return new Map(runs.map((r) => [r.id, r]));
  });

  /** Negative controls: the latest persisted suite run (current gate) wins over the committed snapshot. */
  ncRun = $derived(this.negativeControls.data?.latestSuiteRun ?? null);
  ncSummary = $derived(this.ncRun?.results.negative_controls ?? this.negativeControls.data?.file ?? null);

  constructor(ws: string) {
    this.ws = ws;
  }

  /** Latest full run of `suite`, or null when it never ran (or is still loading). */
  latestRun(suite: CaseSuite): EvalSuiteRun | null {
    const id = this.latestIds[suite];
    return id ? (this.latestRuns.data?.get(id) ?? null) : null;
  }

  /** A suite run adds a run to the list, may persist a new negative-control run, and changes cases' latest results. */
  afterRun = (): void => {
    void this.suiteRuns.load();
    void this.negativeControls.load();
  };
}
