<script lang="ts">
  import { untrack } from "svelte";
  import { displayTitle } from "../inbox/logic";
  import { int, pathOf, pct } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { countByStatus, reasonText, suggestedCheck, rowStatus, runIdOf, statusWords, windowLabel, type RowStatus } from "./priority";
  import ScoreBars from "./ScoreBars.svelte";
  import TrendCell from "./TrendCell.svelte";
  import type { PageGsc, PrioritiesData } from "./types";

  let { ws, data, brand }: { ws: string; data: PrioritiesData; brand: string } = $props();

  const PAGE = 5;
  type Filter = "all" | RowStatus;

  const uid = $props.id();
  // The top scores can all belong to drafts already in the inbox.
  let filter = $state<Filter>(untrack(() => data.selected.length ? "selected" : "all"));
  let shown = $state(PAGE);
  let open = $state<Record<string, boolean>>({});
  let trends = $state<Record<string, PageGsc | null>>({});

  const selectedIds = $derived(new Set(data.selected.map((s) => s.pageId)));
  const counts = $derived(countByStatus(data.ranked, selectedIds));
  const ranked = $derived(data.ranked.map((item, i) => ({ item, rank: i + 1, status: rowStatus(item, selectedIds) })));
  const filtered = $derived(filter === "all" ? ranked : ranked.filter((r) => r.status === filter));
  const visible = $derived(filtered.slice(0, shown));
  // Counts go in the label: Segmented's faded count style falls under 4.5:1 on white.
  const filters = $derived<{ value: Filter; label: string }[]>([
    { value: "all", label: `All ${data.ranked.length}` },
    { value: "selected", label: `Selected ${counts.selected}` },
    { value: "excluded", label: `Excluded ${counts.excluded}` },
    { value: "eligible", label: `Eligible ${counts.eligible}` },
  ]);

  const toggle = (id: string) => {
    open = { ...open, [id]: !open[id] };
  };
</script>

<div class="toolbar">
  <Segmented options={filters} bind:value={filter} label="Filter ranked pages" onchange={() => (shown = PAGE)} />
  <span class="count">
    Showing <span class="num">{Math.min(shown, filtered.length)}</span> of <span class="num">{filtered.length}</span> pages
  </span>
</div>

{#if filtered.length === 0}
  <p class="none">No pages in this group. Choose All to see every ranked page.</p>
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="table-scroll" tabindex="0" role="region" aria-label="Ranked pages">
    <table class="data prio">
      <caption class="visually-hidden">
        Pages ranked by refresh priority, out of 1. The reason names the signals behind each score.
      </caption>
      <thead>
        <tr>
          <th scope="col" class="r rank-col">Rank</th>
          <th scope="col" class="page-col">Page</th>
          <th scope="col">Why it ranks</th>
          <th scope="col" class="r trend-col">Search traffic</th>
          <th scope="col" class="r score-col">Priority</th>
          <th scope="col" class="status-col">Status</th>
        </tr>
      </thead>
      <tbody>
        {#each visible as { item, rank, status } (item.pageId)}
          {@const b = item.breakdown}
          {@const runId = runIdOf(b.exclusionReasons)}
          {@const words = statusWords(status, b.exclusionReasons, data.limit)}
          {@const detailId = `${uid}-d-${item.pageId}`}
          <tr data-testid="priority-row" data-page-id={item.pageId} data-status={status} data-run-id={runId ?? undefined} class={status}>
            <td class="r rank" data-label="Rank"><span class="num">{rank}</span></td>
            <td class="page" data-label="Page">
              <a class="path" href={item.url} target="_blank" rel="noopener noreferrer">
                {displayTitle(item.title) || pathOf(item.url)}<span class="visually-hidden"> (opens in a new tab)</span>
              </a>
              {#if item.title}<span class="page-title">{pathOf(item.url)}</span>{/if}
            </td>
            <td class="why" data-label="Why it ranks">
              <p>{reasonText(b, brand)}</p>
              {#if !runId && b.declineMetric === "adjusted_ctr" && b.gscDecay >= 0.1}
                <p class="muted-s">Check the title and search snippet before editing the body.</p>
              {/if}
              <button type="button" class="toggle" aria-expanded={!!open[item.pageId]} aria-controls={detailId} onclick={() => toggle(item.pageId)}>
                {open[item.pageId] ? "Hide details" : "Show details"}<span class="visually-hidden"> for {pathOf(item.url)}</span>
              </button>
            </td>
            <td class="r trend" data-label="Search traffic">
              <TrendCell {ws} pageId={item.pageId} gscMode={data.gscMode} onloaded={(g) => (trends[item.pageId] = g)} />
            </td>
            <td class="r score" data-label="Priority">
              <span class="num total">{item.score.toFixed(2)}</span> <span class="of">of 1</span>
            </td>
            <td class="status" data-label="Status">
              <ul class="words">
                {#each words as w, j (j)}
                  <li class={w.tone}>
                    {#if w.tone !== "eligible"}<i class="sq {w.tone}" aria-hidden="true"></i>{/if}{w.text}
                  </li>
                {/each}
              </ul>
              {#if runId}
                <a class="run-link" href={router.href("inbox", runId)} data-testid="priority-run-link">Review the run in the inbox</a>
              {:else if !b.excluded || b.exclusionReasons.every((reason) => reason === "insufficient_evidence")}
                <button class="start" data-testid="priority-refresh" onclick={() => router.setQuery({ draft: item.pageId })}>Draft changes →</button>
              {/if}
            </td>
          </tr>
          {#if open[item.pageId]}
            {@const g = trends[item.pageId]}
            <tr class="detail-row">
              <td colspan="6">
                <div id={detailId} class="detail" role="region" aria-label={`Why ${pathOf(item.url)} ranks here`}>
                  <div>
                    <h4>What to check first</h4>
                    <p>{suggestedCheck(b)}</p>
                  </div>
                  <div>
                    <h4>Score signals</h4>
                    <ScoreBars breakdown={b} />
                  </div>
                  <div>
                    <h4>Audience questions this page could answer</h4>
                    {#if b.matchedAeoPrompts.length === 0}
                      <p class="muted-s">No prompt is relevant enough, so the AEO gap is 0 of 1.</p>
                    {:else}
                      <ul class="list">
                        {#each b.matchedAeoPrompts as m (m.promptId)}
                          <li>
                            <span>{m.text}</span>
                            <span class="muted-s">
                              Relevance <span class="num">{m.relevance.toFixed(2)}</span> of 1. {brand} named in
                              <span class="num">{pct(m.mentionRate)}</span> of answers.
                            </span>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                  <div>
                    <h4>Striking-distance queries</h4>
                    {#if b.strikingQueries.length === 0}
                      <p class="muted-s">No query averages position 8 to 20 with enough impressions.</p>
                    {:else}
                      <table class="data mini">
                        <thead>
                          <tr><th scope="col">Query</th><th scope="col" class="r">Position</th><th scope="col" class="r">Impressions</th></tr>
                        </thead>
                        <tbody>
                          {#each b.strikingQueries as q (q.query)}
                            <tr><td>{q.query}</td><td class="r num">{q.position.toFixed(1)}</td><td class="r num">{int(q.impressions)}</td></tr>
                          {/each}
                        </tbody>
                      </table>
                    {/if}
                  </div>
                  <div>
                    <h4>Search traffic windows</h4>
                    {#if g?.comparable === false}
                      <p class="muted-s">Too few consecutive weeks for a comparison. Missing weeks have unknown traffic.</p>
                    {:else if g}
                      <table class="data mini">
                        <thead>
                          <tr>
                            <th scope="col">Window</th>
                            <th scope="col" class="r">Clicks</th>
                            <th scope="col" class="r">Impressions</th>
                            <th scope="col" class="r">CTR</th>
                          </tr>
                        </thead>
                        <tbody>
                          {#each [g.firstWindow, g.lastWindow] as w, j (j)}
                            <tr>
                              <td>{windowLabel(w)}</td>
                              <td class="r num">{int(w.clicks)}</td>
                              <td class="r num">{int(w.impressions)}</td>
                              <td class="r num">{pct(w.ctr, 1)}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                      <p class="muted-s"><span class="num">{g.weeks}</span> weeks of {g.source === "live_oauth" ? "live" : "fixture"} rows. Prior clicks and impressions are scaled to four weeks.</p>
                    {:else if g === null}
                      <p class="muted-s">No Search Console rows for this page.</p>
                    {:else}
                      <p class="muted-s">Loading…</p>
                    {/if}
                    <p class="muted-s"><ExternalLink href={item.url}>Open the live page</ExternalLink></p>
                  </div>
                </div>
              </td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
  {#if filtered.length > shown}
    <div class="more-row">
      <Button size="sm" onclick={() => (shown += PAGE)}>
        Show {Math.min(PAGE, filtered.length - shown)} more pages
      </Button>
      <span class="count"><span class="num">{filtered.length - shown}</span> not shown</span>
    </div>
  {/if}
{/if}

<style>
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-3);
    flex-wrap: wrap;
    margin-bottom: var(--s-3);
  }
  .count {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .none {
    padding: var(--s-4) 0;
    color: var(--text-2);
  }
  /* Contains the visually-hidden text in the rows, so it scrolls with the table instead of widening the page. */
  .table-scroll {
    container: ranks / inline-size;
    position: relative;
  }
  .prio {
    min-width: 58rem;
  }
  .rank-col {
    width: 3.25rem;
  }
  .page-col {
    width: 21%;
  }
  .trend-col {
    width: 10.5rem;
  }
  .score-col {
    width: 5.75rem;
  }
  .status-col {
    width: 13.5rem;
  }
  .rank {
    color: var(--text-2);
  }
  .path {
    display: block;
    font-weight: 500;
    overflow-wrap: anywhere;
    text-decoration-color: var(--line-strong);
  }
  .page-title {
    display: -webkit-box;
    -webkit-line-clamp: 1;
    line-clamp: 1;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin-top: 2px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .score {
    white-space: nowrap;
  }
  .total {
    font-weight: 600;
  }
  .of {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  tr.excluded .total,
  tr.excluded .path {
    color: var(--text-2);
  }
  .words {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .words li {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
  }
  .words li.eligible {
    color: var(--text-2);
  }
  .sq {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    transform: translateY(-1px);
  }
  .sq.selected {
    background: var(--ink);
  }
  /* A refresh waiting for your approval is your move. */
  .sq.awaiting {
    background: var(--signal);
  }
  .sq.held {
    box-shadow: inset 0 0 0 1.5px var(--line-input);
  }
  .run-link {
    display: inline-block;
    margin-top: var(--s-1);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .toggle {
    margin-top: var(--s-1);
    padding: 0;
    min-height: 24px;
    border: 0;
    background: transparent;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
    transition: color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .toggle:hover {
      color: var(--ink);
    }
  }
  @media (pointer: coarse) {
    .toggle {
      min-height: 44px;
    }
  }
  .detail-row td {
    background: var(--surface);
  }
  .detail {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
    gap: var(--s-5);
    padding: var(--s-2) 0;
  }
  .detail h4 {
    font-size: var(--t-ui);
    font-weight: 600;
    margin: 0 0 var(--s-2);
  }
  .muted-s {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
  }
  .list li {
    display: grid;
    gap: 2px;
  }
  .mini {
    font-size: var(--t-meta);
    margin-bottom: var(--s-2);
  }
  .mini th,
  .mini td {
    padding: var(--s-1) var(--s-2) var(--s-1) 0;
  }
  .more-row {
    display: flex;
    align-items: center;
    gap: var(--s-3);
    padding-top: var(--s-3);
  }

  /* Collapse when the available panel is narrower than the full table, including on tablets. */
  @container ranks (max-width: 58rem) {
    .prio {
      min-width: 0;
    }
    .prio > thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
    }
    .prio,
    .prio > tbody,
    .prio > tbody > tr,
    .prio > tbody > tr > td {
      display: block;
    }
    .prio > tbody > tr[data-testid="priority-row"] {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: var(--s-2) var(--s-3);
      padding: var(--s-3) 0;
      border-bottom: 1px solid var(--line);
    }
    .prio > tbody > tr > td {
      padding: 0;
      border: 0;
      text-align: left;
    }
    .prio > tbody > tr > td[data-label]::before {
      content: attr(data-label);
      display: block;
      font-size: var(--t-meta);
      line-height: var(--lh-meta);
      color: var(--text-2);
    }
    .rank {
      grid-column: 1;
    }
    .rank::before {
      display: inline !important;
      margin-right: var(--s-1);
    }
    .score {
      grid-column: 2;
      grid-row: 1;
      text-align: right;
    }
    .page,
    .why,
    .trend,
    .status {
      grid-column: 1 / -1;
    }
    .detail-row td {
      padding: var(--s-3) 0;
    }
  }
  .start { margin-top: 6px; min-height: 32px; padding: 0 10px; background: var(--surface); color: var(--ink); border: 1px solid var(--line-strong); border-radius: var(--r-1); font-weight: 600; }
  .start:hover { background: var(--signal-tint); border-color: var(--signal-line); }
  @media (pointer: coarse) { .start { min-height: 44px; } }
</style>
