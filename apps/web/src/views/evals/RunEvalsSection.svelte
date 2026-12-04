<script lang="ts">
  import { errorMessage, getCosts, runEvals, type EvalSuite, type EvalSuiteRunResult } from "$lib/api";
  import { int, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { toast } from "$lib/toast.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import { DETERMINISTIC_SUITES, judgeEstimate, passSummary, SUITE_INFO, SUITE_ORDER, suiteLines } from "./evals";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";
  import SuiteResult from "./SuiteResult.svelte";
  import SuiteRunsList from "./SuiteRunsList.svelte";

  let { data }: { data: EvalsData } = $props();

  let selected = $state<Record<EvalSuite, boolean>>({
    invariants: true,
    negative_controls: true,
    regressions: true,
    golden: true,
    judge: false,
  });
  let confirming = $state(false);
  let running = $state(false);
  let result = $state<EvalSuiteRunResult | null>(null);
  let runError = $state<unknown>(null);
  let confirmBox = $state<HTMLElement | null>(null);

  const chosen = $derived(SUITE_ORDER.filter((s) => selected[s]));

  /** Past judge spend, read only once the judge is opted into. */
  const costs = resource((signal) => getCosts(data.ws, { groupBy: "purpose" }, signal));
  const judgeLedger = $derived(costs.data?.groups.find((g) => g.key === "judge") ?? null);
  const regressionCases = $derived((data.cases.data?.items ?? []).filter((c) => c.kind === "regression").length);
  const lastRegressions = $derived(data.suiteRuns.data?.items.find((r) => r.summary.regressions)?.summary.regressions ?? null);
  const caught = $derived(typeof lastRegressions?.caught_deterministically === "number" ? lastRegressions.caught_deterministically : null);
  const estimate = $derived(
    judgeEstimate({ ledger: judgeLedger, rounds: data.rounds.data?.rounds, regressionCases, caughtDeterministically: caught }),
  );

  function onJudgeChange() {
    if (selected.judge && costs.loadedAt === null && !costs.loading) void costs.load();
    if (!selected.judge) confirming = false;
  }

  function start() {
    if (chosen.length === 0 || running) return;
    if (selected.judge) {
      confirming = true;
      return;
    }
    void run(false);
  }

  async function run(judge: boolean) {
    confirming = false;
    running = true;
    runError = null;
    try {
      const res = await runEvals(data.ws, { suites: [...chosen], ...(judge ? { judge: true } : {}) });
      result = res;
      toast.push({
        tone: res.passed ? "ok" : "bad",
        title: res.passed ? "Evals passed" : "Evals failed",
        body: passSummary(suiteLines(res.summary)),
        timeoutMs: 8000,
      });
      data.afterRun();
    } catch (err) {
      runError = err;
    } finally {
      running = false;
    }
  }

  $effect(() => {
    if (confirming) confirmBox?.focus();
  });
</script>

<Section
  id="run-evals"
  title="Run evals"
  lede="Re-check stored drafts against the guardrails as they are now. The deterministic suites make no LLM calls; each run is saved with its full results."
>
  <form
    class="run"
    onsubmit={(e) => {
      e.preventDefault();
      start();
    }}
  >
    <fieldset>
      <legend>Suites</legend>
      <div class="suites">
        {#each DETERMINISTIC_SUITES as s (s)}
          <label class="suite">
            <input type="checkbox" name="suite" value={s} bind:checked={selected[s]} data-testid="suite-{s}" disabled={running} />
            <span>
              <span class="name">{SUITE_INFO[s].label}</span>
              <span class="small muted desc">{SUITE_INFO[s].description}</span>
            </span>
          </label>
        {/each}
      </div>
      <label class="suite judge">
        <input
          type="checkbox"
          name="suite"
          value="judge"
          bind:checked={selected.judge}
          onchange={onJudgeChange}
          data-testid="judge-toggle"
          disabled={running}
        />
        <span>
          <span class="name">{SUITE_INFO.judge.label} <Badge tone="warn">Opt-in, costs money</Badge></span>
          <span class="small muted desc">{SUITE_INFO.judge.description}</span>
        </span>
      </label>
    </fieldset>

    {#if selected.judge}
      <div class="cost" data-testid="judge-cost-warning" role="note" aria-labelledby="judge-cost-title">
        <p id="judge-cost-title" class="cost-title">The judge spends real model budget.</p>
        <p class="small">
          It makes one LLM call per regression case that no deterministic guardrail catches.
          {#if estimate.maxCalls === 0}
            This workspace has no such case right now, so this run should make no LLM calls.
          {:else}
            That is up to <span class="num">{int(estimate.maxCalls)}</span>
            {estimate.maxCalls === 1 ? "call" : "calls"} here{caught === null ? ", counting every case because the regressions suite has not run yet" : ""}.
          {/if}
        </p>
        {#if costs.loading && !costs.data}
          <p class="small muted">Reading past judge spend from the cost ledger…</p>
        {:else if estimate.basis?.source === "ledger" && estimate.perCallUsd !== null}
          <p class="small">
            Past judge calls in this workspace cost <span class="num">{usd(estimate.perCallUsd)}</span> each on average:
            <span class="num">{int(estimate.basis.calls)}</span> calls, <span class="num">{usd(estimate.basis.totalUsd)}</span> in the cost ledger{judgeLedger?.models.length
              ? `, on ${judgeLedger.models.join(", ")}`
              : ""}.
          </p>
        {:else if estimate.basis?.source === "rounds" && estimate.perCallUsd !== null}
          <p class="small">
            This workspace has no judge calls in its cost ledger yet. In the committed M1 rounds the judge cost
            <span class="num">{usd(estimate.perCallUsd)}</span> per page: <span class="num">{usd(estimate.basis.totalUsd)}</span> over
            <span class="num">{int(estimate.basis.calls)}</span> pages.
          </p>
        {:else}
          <p class="small">There is no past judge spend to estimate from.</p>
        {/if}
        {#if costs.error}<p class="xsmall muted">The cost ledger could not be read: {errorMessage(costs.error)}</p>{/if}
        {#if estimate.maxUsd !== null && estimate.maxCalls > 0}
          <p class="est">Estimated cost of this run: up to <span class="num">{usd(estimate.maxUsd)}</span>.</p>
        {/if}
      </div>
    {/if}

    {#if confirming}
      <div class="confirm" role="group" aria-labelledby="judge-confirm-title" tabindex="-1" bind:this={confirmBox} data-testid="judge-confirm-box">
        <p id="judge-confirm-title" class="cost-title">Run the judge and spend real money?</p>
        <p class="small">
          This sends <code>judge: true</code>.
          {#if estimate.maxCalls === 0}
            No regression case needs the judge right now, so no LLM call is expected.
          {:else if estimate.maxUsd !== null}
            Up to <span class="num">{int(estimate.maxCalls)}</span> LLM {estimate.maxCalls === 1 ? "call" : "calls"}, about
            <span class="num">{usd(estimate.maxUsd)}</span> at most.
          {:else}
            Up to <span class="num">{int(estimate.maxCalls)}</span> LLM {estimate.maxCalls === 1 ? "call" : "calls"}, with no past spend to estimate the cost from.
          {/if}
          It cannot be cancelled once started.
        </p>
        <div class="actions">
          <Button variant="danger" data-testid="judge-confirm" onclick={() => run(true)}>Spend it and run</Button>
          <Button variant="ghost" data-testid="judge-cancel" onclick={() => (confirming = false)}>Cancel</Button>
        </div>
      </div>
    {:else}
      <div class="actions">
        <Button type="submit" variant="primary" busy={running} disabled={chosen.length === 0} data-testid="eval-run-start">
          {running ? "Running" : selected.judge ? "Review the cost and run" : "Run deterministic evals"}
        </Button>
        <span class="small muted" aria-live="polite">
          {#if chosen.length === 0}
            Pick at least one suite.
          {:else if running}
            Running {chosen.length === 1 ? "1 suite" : `${chosen.length} suites`}…
          {:else}
            {chosen.length === 1 ? "1 suite" : `${chosen.length} suites`} selected{selected.judge ? ", including the judge" : ""}.
          {/if}
        </span>
      </div>
    {/if}
  </form>

  {#if runError}
    <div class="gap"><ErrorNotice error={runError} retry={start} /></div>
  {/if}

  {#if result}
    <div class="live" aria-live="polite">
      <h3 class="sub">This run</h3>
      <SuiteResult run={result} runIds={result.runIds} testid="eval-suite-result" />
    </div>
  {/if}

  <SuiteRunsList {data} />
</Section>

<style>
  .run {
    display: grid;
    gap: var(--s-4);
  }
  fieldset {
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  legend {
    padding: 0;
    font-weight: 600;
    margin-bottom: var(--s-2);
  }
  .suites {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: var(--s-2) var(--s-6);
  }
  .suite {
    display: flex;
    gap: var(--s-3);
    align-items: flex-start;
    padding: var(--s-2) 0;
    cursor: pointer;
  }
  .suite input {
    margin: 3px 0 0;
    width: 15px;
    height: 15px;
    accent-color: var(--act);
    flex: none;
  }
  .name {
    display: flex;
    gap: var(--s-2);
    align-items: center;
    font-weight: 500;
  }
  .desc {
    display: block;
  }
  .judge {
    margin-top: var(--s-2);
    padding-top: var(--s-3);
    border-top: 1px dashed var(--hair-strong);
  }
  .cost,
  .confirm {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--warn-line);
    border-left: 3px solid var(--warn);
    background: var(--warn-tint);
    border-radius: var(--r-sm);
    max-width: 760px;
  }
  .confirm {
    border-color: var(--bad-line);
    border-left-color: var(--bad);
    background: var(--bad-tint);
  }
  .confirm:focus-visible {
    outline: none;
    box-shadow: var(--focus);
  }
  .cost-title {
    font-weight: 600;
  }
  .est {
    font-weight: 600;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  .gap {
    margin-top: var(--s-4);
  }
  .live {
    margin-top: var(--s-6);
    padding: var(--s-4);
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-md);
  }
  .sub {
    font-size: var(--t-md);
    margin-bottom: var(--s-3);
  }
</style>
