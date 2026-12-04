<script lang="ts">
  import { dateTime, int, relTime } from "$lib/format";
  import { fraction, passSummary, suiteLines } from "./evals";
  import type { EvalsData } from "./state.svelte";

  /** The 30-second read: gate pass rate, whether the gate can fail, regression coverage, and the last suite run. */
  let { data }: { data: EvalsData } = $props();

  const rounds = $derived(data.rounds.data?.rounds ?? []);
  const latest = $derived(rounds.length ? rounds[rounds.length - 1]! : null);
  const nc = $derived(data.ncSummary);
  const ncAll = $derived(!!nc && nc.overall.attempts > 0 && nc.overall.detected === nc.overall.attempts);
  const regressionCount = $derived((data.cases.data?.items ?? []).filter((c) => c.kind === "regression").length);
  const lastRegressions = $derived(data.suiteRuns.data?.items.find((r) => r.summary.regressions)?.summary.regressions ?? null);
  const notCaught = $derived(typeof lastRegressions?.not_caught === "number" ? lastRegressions.not_caught : null);
  const lastRun = $derived(data.suiteRuns.data?.items[0] ?? null);
</script>

<dl class="glance" aria-label="Where quality stands">
  <div class="fig">
    <dt>Eval gate{latest ? `, round ${latest.index}` : ""}</dt>
    <dd class="value num">{latest ? fraction(latest.pages.passed, latest.pages.total) : "—"}</dd>
    <dd class="sub">
      {#if latest}pages pass; <span class="num">{int(latest.pages.total - latest.pages.passed)}</span> blocked{:else if data.rounds.pending}Loading{:else}No round snapshots{/if}
    </dd>
  </div>
  <div class="fig">
    <dt>Negative controls</dt>
    <dd class="value num" class:ok={ncAll} class:bad={!!nc && !ncAll}>{nc ? fraction(nc.overall.detected, nc.overall.attempts) : "—"}</dd>
    <dd class="sub">
      {#if nc}
        corruptions caught, plus <span class="num">{int(nc.baselineRealViolations)}</span> real
        {nc.baselineRealViolations === 1 ? "violation" : "violations"}
      {:else if data.negativeControls.pending}Loading{:else}Not measured yet{/if}
    </dd>
  </div>
  <div class="fig">
    <dt>Regression cases</dt>
    <dd class="value num" class:bad={!!notCaught}>{data.cases.data ? int(regressionCount) : "—"}</dd>
    <dd class="sub">
      {#if !data.cases.data}
        {data.cases.pending ? "Loading" : "Unavailable"}
      {:else if regressionCount === 0}
        none yet: each rejection adds one
      {:else if notCaught === null}
        from rejections, not replayed yet
      {:else if notCaught > 0}
        <span class="num">{int(notCaught)}</span> not caught at the last run
      {:else}
        from rejections, none missed at the last run
      {/if}
    </dd>
  </div>
  <div class="fig">
    <dt>Last suite run</dt>
    <dd class="value" class:ok={lastRun?.passed === true} class:bad={lastRun?.passed === false}>
      {lastRun ? (lastRun.passed ? "Passed" : "Failed") : data.suiteRuns.data ? "Never run" : "—"}
    </dd>
    <dd class="sub">
      {#if lastRun}
        <time datetime={lastRun.createdAt} title={dateTime(lastRun.createdAt)}>{relTime(lastRun.createdAt)}</time>: {passSummary(suiteLines(lastRun.summary)).toLowerCase()}
      {:else if data.suiteRuns.data}
        Run the deterministic evals below
      {:else}
        {data.suiteRuns.pending ? "Loading" : "Unavailable"}
      {/if}
    </dd>
  </div>
</dl>

<style>
  .glance {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    margin: var(--s-6) 0 0;
    border-top: 1px solid var(--ink);
    border-bottom: 1px solid var(--hair);
  }
  @container evals (max-width: 700px) {
    .glance {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  .fig {
    padding: var(--s-3) var(--s-4) var(--s-4);
    border-left: 1px solid var(--hair);
    min-width: 0;
  }
  .fig:first-child {
    border-left: 0;
    padding-left: 0;
  }
  dt {
    font-size: var(--t-sm);
    color: var(--graphite);
  }
  dd {
    margin: 0;
  }
  .value {
    margin-top: var(--s-1);
    font-size: 1.75rem;
    line-height: 1.15;
    color: var(--ink);
  }
  .value:not(.num) {
    font-family: var(--font-display);
    font-weight: 500;
  }
  .value.ok {
    color: var(--ok);
  }
  .value.bad {
    color: var(--bad);
  }
  .sub {
    margin-top: var(--s-1);
    font-size: var(--t-sm);
    color: var(--graphite);
  }
</style>
