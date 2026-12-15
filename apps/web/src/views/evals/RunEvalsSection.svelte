<script lang="ts">
  import { errorMessage, getCosts, runEvals, type EvalSuite, type EvalSuiteRunResult } from "$lib/api";
  import { plural, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { toast } from "$lib/toast.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import { dailyRequests } from "$lib/daily-requests.svelte";
  import DailyRequests from "$lib/ui/DailyRequests.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { DETERMINISTIC_SUITES, judgeEstimate, passSummary, SUITE_INFO, SUITE_ORDER, suiteLabel, suiteLines } from "./evals";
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
  const usage = dailyRequests(() => data.ws, () => selected.judge && !running);
  let result = $state<EvalSuiteRunResult | null>(null);
  let runError = $state<unknown>(null);
  let confirmBox = $state<HTMLElement | null>(null);

  const chosen = $derived(SUITE_ORDER.filter((s) => selected[s]));
  const chosenNames = $derived.by(() => {
    const names = chosen.map((s, i) => (i === 0 ? suiteLabel(s) : suiteLabel(s).toLowerCase()));
    return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? "");
  });
  const runLabel = $derived(`Run ${plural(chosen.length, "suite")}`);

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
    if (judge && usage.blocked()) return;
    confirming = false;
    running = true;
    runError = null;
    try {
      const res = await runEvals(data.ws, { suites: [...chosen], ...(judge ? { judge: true } : {}) });
      result = res;
      const lines = suiteLines(res.summary);
      toast.push({
        tone: lines.every((line) => line.state === "skipped") ? "info" : res.passed ? "ok" : "bad",
        title: passSummary(lines),
        body: "Saved with its full results under Recent suite runs.",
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
  title="Replay saved drafts"
  lede="Check existing drafts against today’s rules. This does not generate new drafts or compare models. Deterministic suites use no model calls."
>
  <form
    class="run"
    onsubmit={(e) => {
      e.preventDefault();
      start();
    }}
  >
    <fieldset>
      <legend>Deterministic suites <span class="legend-note">No LLM calls</span></legend>
      <div class="suites">
        {#each DETERMINISTIC_SUITES as s (s)}
          <label class="suite">
            <input type="checkbox" name="suite" value={s} bind:checked={selected[s]} data-testid="suite-{s}" disabled={running} />
            <span>
              <span class="name">{SUITE_INFO[s].label}</span>
              <span class="desc">{SUITE_INFO[s].description}</span>
            </span>
          </label>
        {/each}
      </div>
    </fieldset>

    <div class="optin">
      <fieldset>
        <legend>Opt in <span class="legend-note">Uses model quota</span></legend>
        <label class="suite">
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
            <span class="name">{SUITE_INFO.judge.label} <Badge tone="warn">Uses model tokens</Badge></span>
            <span class="desc">{SUITE_INFO.judge.description}</span>
          </span>
        </label>
      </fieldset>
    </div>

    {#if selected.judge}
      <DailyRequests {usage} expected={estimate.maxCalls} />
      <div class="cost" data-testid="judge-cost-warning" role="note" aria-labelledby="judge-cost-title">
        <p id="judge-cost-title" class="cost-title">The judge uses your configured model provider.</p>
        <p>
          It makes one LLM call per regression case that no deterministic guardrail catches.
          {#if estimate.maxCalls === 0}
            This workspace has no such case right now, so this run should make no LLM calls.
          {:else}
            That is up to {plural(estimate.maxCalls, "call")} here{caught === null ? ", counting every case because the regressions suite has not run yet" : ""}.
          {/if}
        </p>
        {#if costs.loading && !costs.data}
          <p class="muted">Reading past judge usage…</p>
        {:else if estimate.basis?.source === "ledger" && estimate.perCallUsd !== null}
          <p>
            Past judge calls in this workspace averaged <span class="num">{usd(estimate.perCallUsd)}</span> each in recorded or estimated usage.
            {plural(estimate.basis.calls, "call")}, <span class="num">{usd(estimate.basis.totalUsd)}</span> in the cost ledger{judgeLedger?.models.length
              ? `, on ${judgeLedger.models.join(", ")}`
              : ""}.
          </p>
        {:else if estimate.basis?.source === "rounds" && estimate.perCallUsd !== null}
          <p>
            This workspace has no judge calls in its cost ledger yet. In the committed rounds the judge cost
            <span class="num">{usd(estimate.perCallUsd)}</span> per page: <span class="num">{usd(estimate.basis.totalUsd)}</span> over
            {plural(estimate.basis.calls, "page")}.
          </p>
        {:else}
          <p>There are no past judge calls to estimate usage from.</p>
        {/if}
        {#if costs.error}<p class="muted">The cost ledger could not be read: {errorMessage(costs.error)}</p>{/if}
        {#if estimate.maxUsd !== null && estimate.maxCalls > 0}
          <p class="est">Estimated usage value at the historical average, <span class="num">{usd(estimate.maxUsd)}</span>.</p>
        {/if}
      </div>
    {/if}

    {#if confirming}
      <div class="confirm" role="group" aria-labelledby="judge-confirm-title" tabindex="-1" bind:this={confirmBox} data-testid="judge-confirm-box">
        <p id="judge-confirm-title" class="cost-title">Run the judge with your model provider?</p>
        <p>
          CLI runs use the CLI’s configured account. API credentials can incur charges.
          {#if estimate.maxCalls === 0}
            No regression case needs the judge right now, so no LLM call is expected.
          {:else if estimate.maxUsd !== null}
            Up to {plural(estimate.maxCalls, "LLM call")}, about <span class="num">{usd(estimate.maxUsd)}</span> at past average rates.
          {:else}
            Up to {plural(estimate.maxCalls, "LLM call")}, with no prior judge usage to base an estimate on.
          {/if}
          It cannot be cancelled once started.
        </p>
        <div class="actions">
          <Button variant="danger" disabled={usage.blocked()} data-testid="judge-confirm" onclick={() => run(true)}>Run {plural(chosen.length, "suite")} with the judge</Button>
          <Button variant="ghost" data-testid="judge-cancel" onclick={() => (confirming = false)}>Cancel</Button>
        </div>
      </div>
    {:else}
      <div class="actions">
        <Button type="submit" variant="primary" busy={running} disabled={chosen.length === 0 || (selected.judge && usage.blocked())} data-testid="eval-run-start">
          {running ? `Running ${plural(chosen.length, "suite")}…` : selected.judge ? `Review usage and run ${plural(chosen.length, "suite")}` : runLabel}
        </Button>
        <span class="status" aria-live="polite">
          {#if chosen.length === 0}
            Pick at least one suite.
          {:else if running}
            <PixelStrip size="sm" cells={chosen.map(() => ({ tone: "idle" as const }))} label="{plural(chosen.length, 'suite')} running" />
            Running {chosenNames.toLowerCase()}. Results appear here when every suite has finished.
          {:else}
            {chosenNames}.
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
      <h3 class="live-title">This run</h3>
      <SuiteResult run={result} runIds={result.runIds} testid="eval-suite-result" />
    </div>
  {/if}

  <SuiteRunsList {data} />
</Section>

<style>
  .run {
    display: grid;
    gap: var(--s-5);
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
  .legend-note {
    margin-left: var(--s-2);
    font-weight: 400;
    color: var(--text-2);
  }
  .suites {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0 var(--s-6);
    max-width: 960px;
  }
  @container evals (max-width: 639px) {
    .suites {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .suite {
    display: flex;
    gap: var(--s-3);
    align-items: flex-start;
    padding: var(--s-2) 0;
    cursor: pointer;
    max-width: 62ch;
  }
  .suite input {
    margin: 2px 0 0;
    flex: none;
  }
  @media (pointer: coarse) {
    .suite {
      min-height: 44px;
      padding: var(--s-3) 0;
    }
  }
  .name {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-2);
    align-items: center;
    font-weight: 500;
  }
  .desc {
    display: block;
    color: var(--text-2);
  }
  .optin {
    padding-top: var(--s-4);
    border-top: 1px solid var(--line);
  }
  .cost,
  .confirm {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--review-line);
    background: var(--review-tint);
    border-radius: var(--r-2);
    max-width: 760px;
  }
  .confirm {
    border-color: var(--bad-line);
    background: var(--bad-tint);
  }
  .cost-title,
  .est {
    font-weight: 600;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  .status {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--s-2);
    color: var(--text-2);
  }
  .gap {
    margin-top: var(--s-4);
  }
  .live {
    margin-top: var(--s-6);
    padding: var(--s-4);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .live-title {
    margin-bottom: var(--s-3);
  }
</style>
