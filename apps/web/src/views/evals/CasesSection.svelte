<script lang="ts">
  import { tick } from "svelte";
  import type { EvalCase, GoldenCaseResult, JudgeCaseResult, RegressionCaseResult } from "$lib/api";
  import { int, plural } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { score5 } from "./evals";
  import EvalCaseRow from "./EvalCaseRow.svelte";
  import GoldenCaseRow from "./GoldenCaseRow.svelte";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  const list = $derived(data.cases.data);
  const items = $derived(list?.items ?? []);
  const regressionItems = $derived(items.filter((c): c is Extract<EvalCase, { kind: "regression" }> => c.kind === "regression"));
  const goldenItems = $derived(items.filter((c): c is Extract<EvalCase, { kind: "golden" }> => c.kind === "golden"));

  const stored = $derived(new Map((data.golden.data?.cases ?? []).map((c) => [c.id, c.latestEval])));
  const pinnedPasses = $derived(goldenItems.filter((c) => stored.get(c.id)?.passed).length);
  const bar = $derived(goldenItems[0]?.expectation ?? null);
  /** Which round each golden case was pinned from: its run is one of that round's runs, or (in a cloned workspace, whose
   *  runs have new ids) the round drafted with the same prompt version. */
  const roundRuns = $derived(new Map((data.rounds.data?.rounds ?? []).flatMap((r) => r.runIds.map((id) => [id, r.index] as const))));
  const roundPrompts = $derived(new Map((data.rounds.data?.rounds ?? []).flatMap((r) =>
    r.perPage.map((p) => [JSON.stringify([r.promptVersion, p.url]), r.index] as const),
  )));
  const roundOf = (c: Extract<EvalCase, { kind: "golden" }>): number | null =>
    (c.refreshRunId ? roundRuns.get(c.refreshRunId) : undefined) ?? roundPrompts.get(JSON.stringify([c.input.promptVersion, c.pageUrl ?? c.input.pageUrl])) ?? null;

  function byCase<T extends { caseId: string }>(rows: T[] | undefined, at: string | undefined): Map<string, { result: T; at: string }> {
    return new Map(at ? (rows ?? []).map((r) => [r.caseId, { result: r, at }]) : []);
  }

  // `?case=<evalCaseId>` (linked from a rule in the brand view): once the sections above have settled, scroll to the
  // case and mark it. No smooth scroll: it is a jump, not a movement (R1).
  let highlighted = $state<string | null>(null);
  let handledCase: string | null = null;
  let missingCase = $state(false);
  $effect(() => {
    const id = router.query.case;
    const all = data.cases.data?.items;
    if (!id || !all || id === handledCase) return;
    if (data.rounds.pending || data.negativeControls.pending) return;
    const target = all.find((c) => c.id === id);
    if (!target) {
      if (!data.cases.loading) missingCase = true;
      return;
    }
    handledCase = id;
    missingCase = false;
    highlighted = id;
    void tick().then(() => {
      document.querySelector(`[data-testid="eval-case"][data-case-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
    });
  });

  const regRun = $derived(data.latestRun("regressions"));
  const goldenRun = $derived(data.latestRun("golden"));
  const judgeRun = $derived(data.latestRun("judge"));
  const regressions = $derived(byCase<RegressionCaseResult>(regRun?.results.regressions, regRun?.createdAt));
  const goldens = $derived(byCase<GoldenCaseResult>(goldenRun?.results.golden, goldenRun?.createdAt));
  const judged = $derived(byCase<JudgeCaseResult>(judgeRun?.results.judge, judgeRun?.createdAt));
</script>

<Section
  id="eval-cases"
  title="Regression cases"
  lede="Every edit you reject in the inbox becomes a test: the rejected text replays against the current guardrails on each suite run, so the same mistake cannot ship twice."
>
  {#snippet meta()}
    {#if list}{plural(regressionItems.length, "regression case")}, {plural(goldenItems.length, "golden case")}{/if}
  {/snippet}

  {#if missingCase}
    <p class="missing">The linked eval case is not in this workspace any more.</p>
  {/if}

  {#if data.cases.error && !list}
    <ErrorNotice error={data.cases.error} retry={data.cases.load} />
  {:else if !list}
    <Loading label="Loading eval cases" />
  {:else}
    {#if regressionItems.length === 0}
      <EmptyState title="No regression cases yet">
        Each edit you <a href={router.href("inbox")}>reject in the inbox</a> becomes one here, with the reason you gave and the rule it proposes. It then replays
        on every suite run.
      </EmptyState>
    {:else}
      <ul class="cases" aria-label="Regression cases, newest first">
        {#each regressionItems as c (c.id)}
          <EvalCaseRow {c} regression={regressions.get(c.id) ?? null} judge={judged.get(c.id) ?? null} highlighted={highlighted === c.id} />
        {/each}
      </ul>
    {/if}

    {#if goldenItems.length}
      <h3 class="sub" id="golden-title">Golden cases</h3>
      <p class="sub-lede">
        {int(pinnedPasses)} of {plural(goldenItems.length, "pinned verdict")} from the rounds pass. Re-gating them with today's guardrails shows whether the
        gate has quietly loosened{#if goldenRun}.{:else}: none has been re-gated yet, so run the golden set suite below.{/if}
        {#if bar}
          Each page must clear the same bar: a judge score of at least {score5(bar.minOverallScore)}, no dimension below {bar.minDimensionScore}{bar.maxUngroundedClaims ===
          0
            ? " and no ungrounded claim"
            : ""}.
        {/if}
      </p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-scroll" tabindex="0" role="region" aria-labelledby="golden-title">
        <table class="data golden">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Pinned from</th>
              <th scope="col">Pinned verdict</th>
              <th scope="col">Latest re-gate</th>
            </tr>
          </thead>
          <tbody>
            {#each goldenItems as c (c.id)}
              <GoldenCaseRow
                {c}
                round={roundOf(c)}
                stored={stored.get(c.id) ?? null}
                golden={goldens.get(c.id) ?? null}
                highlighted={highlighted === c.id}
              />
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    {#if list.total > items.length}
      <p class="more">Showing the newest {int(items.length)} of {int(list.total)} cases.</p>
    {/if}
  {/if}
</Section>

<style>
  .cases {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line-strong);
  }
  .sub {
    margin-top: var(--s-7);
  }
  .golden {
    min-width: 760px;
  }
  .sub-lede {
    margin: var(--s-1) 0 var(--s-3);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .more,
  .missing {
    margin: var(--s-3) 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
