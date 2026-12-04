<script lang="ts">
  import { dateTime, duration, int, relTime, usd } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { label, passSummary, suiteLabel, suiteLines } from "./evals";
  import type { EvalsData } from "./state.svelte";
  import SuiteRunDetail from "./SuiteRunDetail.svelte";

  let { data }: { data: EvalsData } = $props();

  let open = $state<string | null>(null);
  const list = $derived(data.suiteRuns.data);
</script>

<h3 class="sub" id="suite-runs-title">Recent suite runs</h3>
{#if data.suiteRuns.error && !list}
  <ErrorNotice error={data.suiteRuns.error} retry={data.suiteRuns.load} />
{:else if !list}
  <Loading label="Loading suite runs" />
{:else if list.items.length === 0}
  <EmptyState title="No suite runs yet">Run the deterministic evals above. Each run is kept here with its full results.</EmptyState>
{:else}
  <div class="scroll">
    <table class="data runs" aria-labelledby="suite-runs-title">
      <thead>
        <tr>
          <th scope="col">When</th>
          <th scope="col">Suites</th>
          <th scope="col">Result</th>
          <th scope="col" class="r">Duration</th>
          <th scope="col" class="r">LLM spend</th>
          <th scope="col">Trigger</th>
          <th scope="col"><span class="visually-hidden">Details</span></th>
        </tr>
      </thead>
      <tbody>
        {#each list.items as r (r.id)}
          <tr data-testid="eval-suite-run" data-suite-run-id={r.id} data-passed={r.passed} class:open={open === r.id}>
            <td><time datetime={r.createdAt} title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</time></td>
            <td class="suites">{r.suites.map(suiteLabel).join(", ")}</td>
            <td>
              <Badge tone={r.passed ? "ok" : "bad"}>{r.passed ? "Passed" : "Failed"}</Badge>
              <span class="xsmall muted">{passSummary(suiteLines(r.summary))}</span>
            </td>
            <td class="r num">{duration(r.durationMs)}</td>
            <td class="r num">{usd(r.costUsd)}</td>
            <td class="muted">{label(r.trigger)}</td>
            <td class="r">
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
            </td>
          </tr>
          {#if open === r.id}
            <tr class="detail">
              <td colspan="7" id="suite-run-{r.id}">
                <SuiteRunDetail ws={data.ws} id={r.id} />
              </td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
  {#if list.total > list.items.length}
    <p class="small muted more">Showing the newest <span class="num">{int(list.items.length)}</span> of <span class="num">{int(list.total)}</span> runs.</p>
  {/if}
{/if}

<style>
  .sub {
    margin: var(--s-7) 0 var(--s-2);
    font-size: var(--t-md);
  }
  .scroll {
    overflow-x: auto;
  }
  .runs td {
    vertical-align: middle;
  }
  .suites {
    max-width: 280px;
  }
  tr.open td {
    border-bottom-color: transparent;
  }
  .detail td {
    background: var(--canvas);
    padding: var(--s-3) var(--s-4) var(--s-4);
  }
  .more {
    margin-top: var(--s-3);
  }
</style>
