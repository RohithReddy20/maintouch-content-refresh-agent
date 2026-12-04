<script lang="ts">
  import { tick } from "svelte";
  import type { GoldenCaseResult, JudgeCaseResult, RegressionCaseResult } from "$lib/api";
  import { int } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import EvalCaseRow from "./EvalCaseRow.svelte";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  type Kind = "all" | "golden" | "regression";
  const fromQuery = (v: string | undefined): Kind => (v === "golden" || v === "regression" ? v : "all");
  let kind = $state<Kind>(fromQuery(router.query.kind));

  const list = $derived(data.cases.data);
  const items = $derived(list?.items ?? []);
  const counts = $derived({
    golden: items.filter((c) => c.kind === "golden").length,
    regression: items.filter((c) => c.kind === "regression").length,
  });
  const shown = $derived(kind === "all" ? items : items.filter((c) => c.kind === kind));

  const stored = $derived(new Map((data.golden.data?.cases ?? []).map((c) => [c.id, c.latestEval])));

  function byCase<T extends { caseId: string }>(rows: T[] | undefined, at: string | undefined): Map<string, { result: T; at: string }> {
    return new Map(at ? (rows ?? []).map((r) => [r.caseId, { result: r, at }]) : []);
  }
  // `?case=<evalCaseId>` (linked from a rule in the brand view): once the sections above have settled, show the case,
  // scroll to it and highlight it.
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
    if (kind !== "all" && kind !== target.kind) {
      kind = target.kind;
      router.setQuery({ kind: target.kind });
    }
    highlighted = id;
    void tick().then(() => {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      document
        .querySelector(`[data-testid="eval-case"][data-case-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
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
  lede="Every rejection in the approval inbox becomes a regression case that replays the rejected hunk. Golden cases pin the M1 eval verdicts so the gate cannot quietly loosen."
>
  {#snippet meta()}
    <Segmented
      label="Filter cases by kind"
      testidPrefix="eval-case-filter"
      options={[
        { value: "all", label: "All", count: items.length },
        { value: "regression", label: "Regression", count: counts.regression },
        { value: "golden", label: "Golden", count: counts.golden },
      ]}
      bind:value={kind}
      onchange={(v) => router.setQuery({ kind: v === "all" ? null : v })}
    />
  {/snippet}

  {#if missingCase}
    <p class="small muted missing">The linked eval case isn't in this workspace any more.</p>
  {/if}

  {#if data.cases.error && !list}
    <ErrorNotice error={data.cases.error} retry={data.cases.load} />
  {:else if !list}
    <Loading label="Loading eval cases" />
  {:else if items.length === 0}
    <EmptyState title="No eval cases yet">
      Golden cases come from an M1 eval run (<code>pnpm m1:run</code>). Regression cases appear when you
      <a href={router.href("inbox")}>reject a hunk in the approval inbox</a>.
    </EmptyState>
  {:else if shown.length === 0}
    {#if kind === "regression"}
      <EmptyState title="No regression cases yet">
        <a href={router.href("inbox")}>Reject a hunk in the approval inbox</a> and its regression case appears here, with the rule it proposes.
      </EmptyState>
    {:else}
      <EmptyState title="No golden cases in this workspace">They are written when an M1 eval run is evaluated (<code>pnpm m1:run</code>).</EmptyState>
    {/if}
  {:else}
    <div class="scroll">
      <table class="data cases">
        <caption class="visually-hidden">Eval cases with their source, rejection reason, expected check and latest result</caption>
        <thead>
          <tr>
            <th scope="col">Case</th>
            <th scope="col">Source</th>
            <th scope="col">Rejection reason</th>
            <th scope="col">Expected check</th>
            <th scope="col">Latest result</th>
          </tr>
        </thead>
        <tbody>
          {#each shown as c (c.id)}
            <EvalCaseRow
              {c}
              stored={c.kind === "golden" ? (stored.get(c.id) ?? null) : null}
              regression={regressions.get(c.id) ?? null}
              golden={goldens.get(c.id) ?? null}
              judge={judged.get(c.id) ?? null}
              highlighted={highlighted === c.id}
            />
          {/each}
        </tbody>
      </table>
    </div>
    {#if list.total > items.length}
      <p class="small muted more">Showing the newest <span class="num">{int(items.length)}</span> of <span class="num">{int(list.total)}</span> cases.</p>
    {/if}
  {/if}
</Section>

<style>
  .scroll {
    overflow-x: auto;
  }
  .more {
    margin-top: var(--s-3);
  }
  .missing {
    margin-bottom: var(--s-3);
  }
</style>
