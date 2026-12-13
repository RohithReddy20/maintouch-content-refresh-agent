<script lang="ts">
  import { dateTime, duration, int, relTime, usd } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { passSummary, suiteLabel, suiteLines, type SuiteState } from "./evals";
  import type { EvalsData } from "./state.svelte";
  import SuiteRunDetail from "./SuiteRunDetail.svelte";

  /** The persistent record: every suite run with its result, one row each, expandable to the full results. */
  let { data }: { data: EvalsData } = $props();

  let open = $state<string | null>(null);
  const list = $derived(data.suiteRuns.data);
  const TONE: Record<SuiteState, "ok" | "bad" | "idle"> = { passed: "ok", failed: "bad", skipped: "idle" };
  const TRIGGER: Record<string, string> = { api: "Started by hand", schedule: "Scheduled", test: "Test run" };
</script>

<h3 class="sub" id="suite-runs-title">Recent suite runs</h3>
{#if data.suiteRuns.error && !list}
  <ErrorNotice error={data.suiteRuns.error} retry={data.suiteRuns.load} />
{:else if !list}
  <Loading label="Loading suite runs" />
{:else if list.items.length === 0}
  <EmptyState title="No suite runs yet">Run the deterministic suites above. Each run is kept here with its full results.</EmptyState>
{:else}
  <ul class="runs" aria-labelledby="suite-runs-title">
    {#each list.items as r (r.id)}
      {@const lines = suiteLines(r.summary)}
      <li class="run" data-testid="eval-suite-run" data-suite-run-id={r.id} data-passed={r.passed} class:open={open === r.id}>
        <time class="when" datetime={r.createdAt} title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</time>
        <span class="state">
          {#if lines.every((line) => line.state === "skipped")}
            <Badge>Untested</Badge>
          {:else}
            <Badge tone={r.passed ? "ok" : "bad"}>{r.passed ? "Passed" : "Failed"}</Badge>
          {/if}
          <PixelStrip size="xs" cells={lines.map((l) => ({ tone: TONE[l.state] }))} label={lines.map((l) => `${l.label} ${l.state}`).join(", ")} />
        </span>
        <span class="what">
          {passSummary(lines)}
          <span class="suites">{r.suites.map(suiteLabel).join(", ")}</span>
        </span>
        <span class="cost">
          Took <span class="num">{duration(r.durationMs)}</span>, <span class="num">{usd(r.costUsd)}</span> in usage value, which may include estimates
          <span class="trigger">{TRIGGER[r.trigger] ?? r.trigger}</span>
        </span>
        <span class="toggle">
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={open === r.id}
            aria-controls="suite-run-{r.id}"
            data-testid="eval-suite-run-toggle"
            onclick={() => (open = open === r.id ? null : r.id)}
          >
            {open === r.id ? "Hide results" : "View results"}
          </Button>
        </span>
        {#if open === r.id}
          <div class="detail" id="suite-run-{r.id}">
            <SuiteRunDetail ws={data.ws} id={r.id} />
          </div>
        {/if}
      </li>
    {/each}
  </ul>
  {#if list.total > list.items.length}
    <p class="more">Showing the newest {int(list.items.length)} of {int(list.total)} runs.</p>
  {/if}
{/if}

<style>
  .sub {
    margin: var(--s-7) 0 var(--s-3);
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: max-content max-content minmax(0, 1fr) max-content max-content;
    column-gap: var(--s-5);
    border-top: 1px solid var(--line-strong);
  }
  .run {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: subgrid;
    align-items: baseline;
    row-gap: var(--s-2);
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--line);
  }
  .when {
    white-space: nowrap;
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
  }
  .suites,
  .trigger {
    display: block;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .cost {
    color: var(--text-2);
    text-align: right;
  }
  .cost .num {
    color: var(--ink);
  }
  .detail {
    grid-column: 1 / -1;
    padding: var(--s-3) var(--s-4) var(--s-4);
    background: var(--canvas);
    border-radius: var(--r-2);
  }
  @container evals (max-width: 759px) {
    .runs {
      grid-template-columns: minmax(0, 1fr) max-content;
      column-gap: var(--s-3);
    }
    .when {
      grid-column: 1;
    }
    .state {
      grid-column: 2;
      justify-self: end;
    }
    .what,
    .cost,
    .detail {
      grid-column: 1 / -1;
    }
    .cost {
      text-align: left;
    }
    .toggle {
      grid-column: 1 / -1;
    }
  }
  .more {
    margin-top: var(--s-3);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
