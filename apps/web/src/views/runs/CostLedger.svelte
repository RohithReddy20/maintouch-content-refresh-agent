<script lang="ts">
  import { dateTime, duration, humanize, int, pct, plural, truncate, usd } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { estimateLevel, purposeLabel } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import type { CostGroup } from "./types";

  let { c }: { c: RunsConsole } = $props();

  type View = "purpose" | "page" | "prompt";
  const view = $derived(c.costGroup as View);

  // Stale rows of another grouping never render under the wrong headings.
  const data = $derived(c.costs.data && c.costs.data.groupBy === view ? c.costs.data : null);
  const totals = $derived(data?.totals ?? null);
  const groupHeading: Record<View, string> = { purpose: "Purpose", page: "Page", prompt: "AEO prompt" };

  function estimateTitle(g: { estimatedCalls: number; calls: number; estimatedUsd: number }): string {
    return `${plural(g.estimatedCalls, "call")} of ${int(g.calls)} priced by estimate (${usd(g.estimatedUsd)}): the provider reported no cost, so tokens were priced at list rates. Codex CLI calls always are.`;
  }

  const meta = (g: CostGroup, k: string): string | null => {
    const v = (g.meta as Record<string, unknown> | null)?.[k];
    return typeof v === "string" && v ? v : null;
  };
</script>

{#snippet estimate(g: { costIsEstimate: boolean; allEstimated: boolean; estimatedCalls: number; calls: number; estimatedUsd: number })}
  {@const level = estimateLevel(g)}
  {#if level !== "none"}
    <Badge tone="warn" title={estimateTitle(g)}>{level === "all" ? "Estimate" : "Part estimate"}</Badge>
  {/if}
{/snippet}

<Panel title="Token and cost ledger" subtitle="Every LLM call this workspace made, from the cost ledger." testid="cost-ledger">
  {#snippet actions()}
    <Segmented
      label="Group costs by"
      testidPrefix="cost-group"
      options={[
        { value: "purpose", label: "By purpose" },
        { value: "page", label: "Per page" },
        { value: "prompt", label: "Per AEO prompt" },
      ]}
      value={view}
      onchange={(v) => (c.costGroup = v)}
    />
  {/snippet}

  {#if c.costs.error && !data}
    <ErrorNotice error={c.costs.error} retry={c.costs.load} />
  {:else if !data}
    <Loading label="Loading the cost ledger" />
  {:else if !totals || totals.calls === 0}
    <EmptyState title="No LLM spend yet">Calls land here as soon as a crawl's brand extraction, an AEO probe or a refresh runs.</EmptyState>
  {:else}
    <div class="summary">
      <div>
        <span class="label">Total</span>
        <span class="big num">{usd(totals.costUsd)}</span>
      </div>
      <div>
        <span class="label">Reported by providers</span>
        <span class="num">{usd(totals.reportedUsd)}</span>
      </div>
      <div>
        <span class="label">Estimated</span>
        <span class="num warn-text">{usd(totals.estimatedUsd)}</span>
        <span class="xsmall muted">{plural(totals.estimatedCalls, "call")}, {pct(totals.costUsd ? totals.estimatedUsd / totals.costUsd : 0)} of spend</span>
      </div>
      <div>
        <span class="label">Calls</span>
        <span class="num">{int(totals.calls)}</span>
        {#if totals.failedCalls}<span class="xsmall bad-text">{int(totals.failedCalls)} failed</span>{/if}
      </div>
      <div>
        <span class="label">Latency, median</span>
        <span class="num">{duration(totals.p50LatencyMs)}</span>
        <span class="xsmall muted">mean {duration(totals.avgLatencyMs)}</span>
      </div>
      <div>
        <span class="label">Period</span>
        <span class="small num">{dateTime(totals.firstAt)}</span>
        <span class="xsmall muted">to {dateTime(totals.lastAt)}</span>
      </div>
    </div>

    {#if totals.costIsEstimate}
      <p class="note xsmall">
        <Badge tone="warn">Estimate</Badge>
        Flagged rows include calls whose provider reported no cost, such as the Codex CLI answer-engine probes. Those are priced
        from token counts at list rates, so treat their dollars as approximate.
      </p>
    {/if}

    <div class="scroll">
      <table class="data">
        <thead>
          <tr>
            <th>{groupHeading[view]}</th>
            <th class="r">Calls</th>
            <th class="r">Input</th>
            <th class="r">Output</th>
            <th class="r">Cache read</th>
            <th class="r">Cache write</th>
            <th class="r">Median latency</th>
            <th class="r">USD</th>
          </tr>
        </thead>
        <tbody>
          {#each data.groups as g (g.key ?? "__none")}
            <tr class:unattributed={g.key === null}>
              <td class="label-cell">
                {#if view === "purpose"}
                  <span>{purposeLabel(g.label)}</span> <code class="xsmall faint">{g.label}</code>
                {:else if view === "page"}
                  {#if g.key === null}
                    <span class="muted">Workspace-level work</span> <span class="xsmall faint">brand, AEO and other calls with no refresh run</span>
                  {:else}
                    <code>{meta(g, "path") ?? g.label}</code>
                    {#if meta(g, "title")}<span class="xsmall muted block">{truncate(meta(g, "title"), 80)}</span>{/if}
                  {/if}
                {:else if g.key === null}
                  <span class="muted">Not an AEO probe</span> <span class="xsmall faint">refresh, brand and other calls</span>
                {:else}
                  <span title={g.label}>{truncate(g.label, 110)}</span>
                  {#if meta(g, "intent")}<span class="xsmall faint block">{humanize(meta(g, "intent")).toLowerCase()}</span>{/if}
                {/if}
                <span class="xsmall faint block">{g.models.join(", ")}</span>
              </td>
              <td class="r num">{int(g.calls)}{#if g.failedCalls}<span class="bad-text xsmall block">{g.failedCalls} failed</span>{/if}</td>
              <td class="r num">{int(g.inputTokens)}</td>
              <td class="r num">{int(g.outputTokens)}</td>
              <td class="r num">{int(g.cacheReadTokens)}</td>
              <td class="r num">{int(g.cacheWriteTokens)}</td>
              <td class="r num">{duration(g.p50LatencyMs)}</td>
              <td class="r usd">
                <span class="num">{usd(g.costUsd)}</span>
                {@render estimate(g)}
              </td>
            </tr>
          {/each}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td class="r num">{int(totals.calls)}</td>
            <td class="r num">{int(totals.inputTokens)}</td>
            <td class="r num">{int(totals.outputTokens)}</td>
            <td class="r num">{int(totals.cacheReadTokens)}</td>
            <td class="r num">{int(totals.cacheWriteTokens)}</td>
            <td class="r num">{duration(totals.p50LatencyMs)}</td>
            <td class="r usd">
              <span class="num">{usd(totals.costUsd)}</span>
              {@render estimate(totals)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  {/if}
</Panel>

<style>
  .summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: var(--s-3) var(--s-5);
    padding-bottom: var(--s-4);
    margin-bottom: var(--s-3);
    border-bottom: 1px solid var(--hair);
  }
  .summary div {
    display: grid;
    gap: 1px;
    align-content: start;
  }
  .label {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .big {
    font-size: var(--t-xl);
  }
  .note {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    margin-bottom: var(--s-3);
    color: var(--graphite);
    max-width: 100ch;
  }
  .scroll {
    overflow-x: auto;
  }
  .label-cell {
    min-width: 260px;
    max-width: 520px;
  }
  .block {
    display: block;
  }
  .usd {
    white-space: nowrap;
  }
  .usd :global(.badge) {
    margin-left: var(--s-1);
  }
  .unattributed td {
    background: var(--wash);
  }
  tfoot th,
  tfoot td {
    padding: var(--s-2) var(--s-3);
    border-top: 1px solid var(--hair-strong);
    border-bottom: 0;
    font-weight: 600;
    text-align: left;
  }
  tfoot td.r {
    text-align: right;
  }
  .warn-text {
    color: var(--warn);
  }
  .bad-text {
    color: var(--bad);
  }
</style>
