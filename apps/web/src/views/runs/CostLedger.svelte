<script lang="ts">
  import { dateTime, duration, humanize, int, pct, plural, truncate } from "$lib/format";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { estimateLevel, purposeLabel, usd2 } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import type { CostGroup } from "./types";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  type View = "purpose" | "page" | "prompt";
  const view = $derived(c.costGroup as View);

  // Stale rows of another grouping never render under the wrong headings.
  const data = $derived(c.costs.data && c.costs.data.groupBy === view ? c.costs.data : null);
  // Totals don't depend on the grouping, so they stay on screen while another grouping loads.
  const totals = $derived(data?.totals ?? c.costs.data?.totals ?? null);
  const groupHeading: Record<View, string> = { purpose: "Purpose", page: "Page", prompt: "AEO prompt" };

  function estimateTitle(g: { estimatedCalls: number; calls: number; estimatedUsd: number }): string {
    return `${plural(g.estimatedCalls, "call")} of ${int(g.calls)} priced by estimate (${usd2(g.estimatedUsd)}): the provider reported no cost, so tokens were priced at list rates.`;
  }

  /** "Dec 4, 2026, 17:23 to 18:01" on one day, else both full stamps. */
  function period(from: string, to: string | null): string {
    const a = dateTime(from);
    const b = dateTime(to);
    const day = (s: string) => s.slice(0, s.lastIndexOf(","));
    return to && day(a) === day(b) ? `${a} to ${b.slice(b.lastIndexOf(",") + 2)}` : `${a} to ${b}`;
  }

  const meta = (g: CostGroup, k: string): string | null => {
    const v = (g.meta as Record<string, unknown> | null)?.[k];
    return typeof v === "string" && v ? v : null;
  };
</script>

{#snippet estimate(g: { costIsEstimate: boolean; allEstimated: boolean; estimatedCalls: number; calls: number; estimatedUsd: number })}
  {@const level = estimateLevel(g)}
  {#if level !== "none"}
    <span class="est" title={estimateTitle(g)}>{level === "all" ? "estimate" : "part estimate"}</span>
  {/if}
{/snippet}

<section class="r-section" aria-labelledby="{uid}-h" data-testid="cost-ledger">
  <header class="r-head">
    <h2 id="{uid}-h">Cost ledger</h2>
    <p class="r-sub">Every LLM call this workspace made: crawls' brand extraction, AEO probes and refresh runs.</p>
  </header>

  {#if c.costs.error && !totals}
    <ErrorNotice error={c.costs.error} retry={c.costs.load} />
  {:else if !totals}
    <div class="r-surface pad"><Loading label="Loading the cost ledger" /></div>
  {:else if totals.calls === 0}
    <div class="r-surface">
      <EmptyState title="No LLM spend yet">Calls land here as soon as a crawl's brand extraction, an AEO probe or a refresh runs.</EmptyState>
    </div>
  {:else}
    <div class="totals">
      <p class="hero">
        <span class="display num">{usd2(totals.costUsd)}</span>
        <span class="hero-sub">spent on {plural(totals.calls, "LLM call")}{totals.firstAt ? `, ${period(totals.firstAt, totals.lastAt)}` : ""}</span>
      </p>
      <dl class="facts">
        <div><dt>Reported by providers</dt><dd class="num">{usd2(totals.reportedUsd)}</dd></div>
        <div>
          <dt>Priced by estimate</dt>
          <dd class="num">{usd2(totals.estimatedUsd)}<span class="muted">, {pct(totals.costUsd ? totals.estimatedUsd / totals.costUsd : 0)} of spend across {plural(totals.estimatedCalls, "call")}</span></dd>
        </div>
        <div>
          <dt>Failed calls</dt>
          <dd class="num" class:bad-text={totals.failedCalls > 0}>{int(totals.failedCalls)} of {int(totals.calls)}</dd>
        </div>
        <div><dt>Median latency</dt><dd class="num">{duration(totals.p50LatencyMs)}<span class="muted">, mean {duration(totals.avgLatencyMs)}</span></dd></div>
      </dl>
      {#if totals.costIsEstimate}
        <p class="r-note">
          Rows marked estimate include calls whose provider reported no cost, such as the Codex CLI answer-engine probes. They are priced from
          token counts at list rates, so treat those dollars as approximate.
        </p>
      {/if}
    </div>

    <div class="r-surface">
      <div class="bar">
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
      </div>
      {#if c.costs.error && !data}
        <div class="pad"><ErrorNotice error={c.costs.error} retry={c.costs.load} /></div>
      {:else if !data}
        <div class="pad"><Loading label="Loading this grouping" /></div>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-scroll" tabindex="0" role="region" aria-label="Costs by {groupHeading[view].toLowerCase()}">
          <table class="data stack">
            <thead>
              <tr>
                <th>{groupHeading[view]}</th>
                <th class="r">Calls</th>
                <th class="r">Input tokens</th>
                <th class="r">Output tokens</th>
                <th class="r">Cache read tokens</th>
                <th class="r">Cache write tokens</th>
                <th class="r">Median latency</th>
                <th class="r">Cost</th>
              </tr>
            </thead>
            <tbody>
              {#each data.groups as g (g.key ?? "__none")}
                <tr class:unattributed={g.key === null}>
                  <td class="lead label-cell">
                    <span class="lbl">
                      {#if view === "purpose"}
                        <span class="strong">{purposeLabel(g.label)}</span>
                      {:else if view === "page"}
                        {#if g.key === null}
                          <span class="strong">Workspace-level work</span>
                          <span class="sub">Brand, AEO and other calls with no refresh run</span>
                        {:else}
                          <span class="strong pth">{meta(g, "path") ?? g.label}</span>
                          {#if meta(g, "title")}<span class="sub">{truncate(meta(g, "title"), 80)}</span>{/if}
                        {/if}
                      {:else if g.key === null}
                        <span class="strong">Not an AEO probe</span>
                        <span class="sub">Refresh, brand and other calls</span>
                      {:else}
                        <span class="strong" title={g.label}>{truncate(g.label, 110)}</span>
                        {#if meta(g, "intent")}<span class="sub">{humanize(meta(g, "intent"))} intent</span>{/if}
                      {/if}
                      <span class="sub">{g.models.join(", ")}</span>
                    </span>
                  </td>
                  <td class="r" data-label="Calls"><span class="num">{int(g.calls)}{#if g.failedCalls}<span class="bad-text">, {g.failedCalls} failed</span>{/if}</span></td>
                  <td class="r num" data-label="Input tokens">{int(g.inputTokens)}</td>
                  <td class="r num" data-label="Output tokens">{int(g.outputTokens)}</td>
                  <td class="r num minor" data-label="Cache read tokens">{int(g.cacheReadTokens)}</td>
                  <td class="r num minor" data-label="Cache write tokens">{int(g.cacheWriteTokens)}</td>
                  <td class="r num" data-label="Median latency">{duration(g.p50LatencyMs)}</td>
                  <td class="r cost" data-label="Cost"><span class="usd"><span class="num">{usd2(g.costUsd)}</span>{@render estimate(g)}</span></td>
                </tr>
              {/each}
            </tbody>
            <tfoot>
              <tr>
                <td class="lead"><span class="strong">Total</span></td>
                <td class="r num" data-label="Calls">{int(totals.calls)}</td>
                <td class="r num" data-label="Input tokens">{int(totals.inputTokens)}</td>
                <td class="r num" data-label="Output tokens">{int(totals.outputTokens)}</td>
                <td class="r num minor" data-label="Cache read tokens">{int(totals.cacheReadTokens)}</td>
                <td class="r num minor" data-label="Cache write tokens">{int(totals.cacheWriteTokens)}</td>
                <td class="r num" data-label="Median latency">{duration(totals.p50LatencyMs)}</td>
                <td class="r cost" data-label="Cost"><span class="usd"><span class="num">{usd2(totals.costUsd)}</span>{@render estimate(totals)}</span></td>
              </tr>
            </tfoot>
          </table>
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .pad {
    padding: 0 var(--s-4);
  }
  .totals {
    display: grid;
    gap: var(--s-3);
  }
  .hero {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--s-1) var(--s-3);
  }
  .hero-sub {
    color: var(--text-2);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-3) var(--s-7);
    margin: 0;
  }
  .facts div {
    display: grid;
    gap: 1px;
  }
  .facts dt {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .facts dd {
    margin: 0;
  }
  .bar {
    padding: var(--s-3) var(--s-4);
    border-bottom: 1px solid var(--line);
  }
  .label-cell {
    min-width: 16rem;
    max-width: 30rem;
  }
  .lbl {
    display: grid;
    gap: 1px;
  }
  .strong {
    font-weight: 500;
  }
  .pth {
    overflow-wrap: anywhere;
  }
  .sub {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .usd {
    display: inline-flex;
    align-items: baseline;
    gap: var(--s-2);
    white-space: nowrap;
  }
  .est {
    font-size: var(--t-meta);
    color: var(--text-2);
    cursor: help;
  }
  .unattributed td {
    background: var(--wash);
  }
  tfoot td {
    padding: var(--s-2) var(--s-3);
    border-top: 1px solid var(--line-strong);
    font-weight: 600;
  }
  @media (max-width: 599px) {
    .label-cell {
      min-width: 0;
      max-width: none;
    }
    .unattributed td {
      background: none;
    }
    .usd {
      white-space: normal;
    }
    tfoot tr {
      border-top: 1px solid var(--line-strong);
    }
    /* On a phone: cost straight under the label, and the cache-token detail stays on wider screens. */
    .table-scroll table.stack tr {
      display: flex;
      flex-direction: column;
    }
    td.lead {
      order: -2;
    }
    td.cost {
      order: -1;
      font-weight: 600;
    }
    .table-scroll td.minor {
      display: none;
    }
    tfoot td {
      border-top: 0;
    }
  }
</style>
