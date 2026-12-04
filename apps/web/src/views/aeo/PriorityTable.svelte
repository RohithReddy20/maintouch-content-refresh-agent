<script lang="ts">
  import { int, pathOf, pct } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { countByStatus, parseExclusion, rowStatus, runIdOf, strongestPart, windowLabel, type RowStatus } from "./priority";
  import ScoreBars from "./ScoreBars.svelte";
  import TrendCell from "./TrendCell.svelte";
  import type { PageGsc, PrioritiesData } from "./types";

  let { ws, data }: { ws: string; data: PrioritiesData } = $props();

  const PAGE = 15;
  type Filter = "all" | RowStatus;

  const uid = $props.id();
  let filter = $state<Filter>("all");
  let shown = $state(PAGE);
  let open = $state<Record<string, boolean>>({});
  let trends = $state<Record<string, PageGsc | null>>({});

  const selectedIds = $derived(new Set(data.selected.map((s) => s.pageId)));
  const counts = $derived(countByStatus(data.ranked, selectedIds));
  const ranked = $derived(data.ranked.map((item, i) => ({ item, rank: i + 1, status: rowStatus(item, selectedIds) })));
  const filtered = $derived(filter === "all" ? ranked : ranked.filter((r) => r.status === filter));
  const visible = $derived(filtered.slice(0, shown));
  const filters = $derived<{ value: Filter; label: string; count: number }[]>([
    { value: "all", label: "All", count: data.ranked.length },
    { value: "selected", label: "Selected", count: counts.selected },
    { value: "excluded", label: "Excluded", count: counts.excluded },
    { value: "eligible", label: "Eligible", count: counts.eligible },
  ]);

  const toggle = (id: string) => {
    open = { ...open, [id]: !open[id] };
  };
</script>

<div class="toolbar">
  <Segmented options={filters} bind:value={filter} label="Filter ranked pages" onchange={() => (shown = PAGE)} />
  <span class="small muted">
    Showing <span class="num">{Math.min(shown, filtered.length)}</span> of <span class="num">{filtered.length}</span>
  </span>
</div>

{#if filtered.length === 0}
  <p class="small muted none">No pages in this group.</p>
{:else}
  <div class="wrap">
    <table class="data prio">
      <caption class="visually-hidden">
        Blog pages ranked by refresh priority. Score is a weighted sum of four signals, each 0 to 1.
      </caption>
      <thead>
        <tr>
          <th scope="col" class="r">#</th>
          <th scope="col">Page</th>
          <th scope="col">Score</th>
          <th scope="col">Signals</th>
          <th scope="col">Clicks and impressions</th>
          <th scope="col">Status</th>
          <th scope="col"><span class="visually-hidden">Details</span></th>
        </tr>
      </thead>
      <tbody>
        {#each visible as { item, rank, status } (item.pageId)}
          {@const b = item.breakdown}
          {@const runId = runIdOf(b.exclusionReasons)}
          {@const strongest = strongestPart(b)}
          {@const detailId = `${uid}-d-${item.pageId}`}
          <tr data-testid="priority-row" data-page-id={item.pageId} data-status={status} data-run-id={runId ?? undefined} class={status}>
            <td class="r num rank">{rank}</td>
            <td class="page">
              <a class="path mono" href={item.url} target="_blank" rel="noopener noreferrer">
                {pathOf(item.url)}<span class="visually-hidden"> (opens in a new tab)</span>
              </a>
              <span class="title xsmall muted">{item.title}</span>
            </td>
            <td class="score">
              <span class="num total">{item.score.toFixed(3)}</span>
              {#if strongest}<span class="xsmall muted" title="Largest raw component; the total weights the four signals differently">highest signal: {strongest.label}</span>{/if}
            </td>
            <td><ScoreBars breakdown={b} /></td>
            <td>
              <TrendCell {ws} pageId={item.pageId} gscMode={data.gscMode} onloaded={(g) => (trends[item.pageId] = g)} />
            </td>
            <td class="status">
              {#if status === "selected"}
                <Badge tone="ok">Selected</Badge>
              {:else if status === "excluded"}
                <Badge>Excluded</Badge>
                <ul class="reasons">
                  {#each b.exclusionReasons as reason (reason)}
                    {@const r = parseExclusion(reason)}
                    <li data-kind={r.kind}>
                      <span class="rlabel">{r.label}</span>
                      {#if r.detail}<span class="muted">{r.detail}</span>{/if}
                    </li>
                  {/each}
                </ul>
              {:else}
                <span class="small muted">Eligible, below the cutoff</span>
              {/if}
              {#if runId}
                <a class="run-link small" href={router.href("inbox", runId)} data-testid="priority-run-link">Open run</a>
              {/if}
            </td>
            <td class="more">
              <Button variant="ghost" size="sm" aria-expanded={!!open[item.pageId]} aria-controls={detailId} onclick={() => toggle(item.pageId)}>
                {open[item.pageId] ? "Hide" : "Why"}<span class="visually-hidden"> for {pathOf(item.url)}</span>
              </Button>
            </td>
          </tr>
          {#if open[item.pageId]}
            {@const g = trends[item.pageId]}
            <tr class="detail-row">
              <td></td>
              <td colspan="6">
                <div id={detailId} class="why" role="region" aria-label={`Why ${pathOf(item.url)} ranks here`}>
                  <div>
                    <h4>Buyer prompts this page could answer</h4>
                    {#if b.matchedAeoPrompts.length === 0}
                      <p class="small muted">No prompt above the relevance floor, so the AEO gap is 0.</p>
                    {:else}
                      <ul class="list">
                        {#each b.matchedAeoPrompts as m (m.promptId)}
                          <li>
                            <span class="small">{m.text}</span>
                            <span class="xsmall muted">
                              relevance <span class="num">{m.relevance.toFixed(2)}</span> · brand named in
                              <span class="num">{pct(m.mentionRate)}</span> of answers
                            </span>
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                  <div>
                    <h4>Striking-distance queries</h4>
                    {#if b.strikingQueries.length === 0}
                      <p class="small muted">No query averages position 8 to 20 with enough impressions.</p>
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
                    {#if g}
                      <table class="data mini">
                        <thead>
                          <tr><th scope="col">Window</th><th scope="col" class="r">Clicks</th><th scope="col" class="r">Impressions</th><th scope="col" class="r">CTR</th></tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>{windowLabel(g.firstWindow)}</td>
                            <td class="r num">{int(g.firstWindow.clicks)}</td>
                            <td class="r num">{int(g.firstWindow.impressions)}</td>
                            <td class="r num">{pct(g.firstWindow.ctr, 1)}</td>
                          </tr>
                          <tr>
                            <td>{windowLabel(g.lastWindow)}</td>
                            <td class="r num">{int(g.lastWindow.clicks)}</td>
                            <td class="r num">{int(g.lastWindow.impressions)}</td>
                            <td class="r num">{pct(g.lastWindow.ctr, 1)}</td>
                          </tr>
                        </tbody>
                      </table>
                      <p class="xsmall muted"><span class="num">{g.weeks}</span> weeks of {g.source === "live_oauth" ? "live" : "fixture"} rows.</p>
                    {:else if g === null}
                      <p class="small muted">No Search Console rows for this page.</p>
                    {:else}
                      <p class="small muted">Loading…</p>
                    {/if}
                    <p class="xsmall"><ExternalLink href={item.url}>Open the live page</ExternalLink></p>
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
        Show {Math.min(PAGE, filtered.length - shown)} more
      </Button>
      <span class="xsmall muted"><span class="num">{filtered.length - shown}</span> not shown</span>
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
  .none {
    padding: var(--s-4) 0;
  }
  .wrap {
    overflow-x: auto;
  }
  .prio td {
    vertical-align: top;
  }
  .rank {
    color: var(--faint);
    width: 2em;
  }
  .page {
    max-width: 320px;
  }
  .path {
    display: block;
    font-size: var(--t-sm);
    overflow-wrap: anywhere;
    color: var(--ink);
    text-decoration: none;
  }
  .path:hover {
    color: var(--act);
    text-decoration: underline;
  }
  .title {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin-top: 2px;
  }
  .score {
    white-space: nowrap;
  }
  .total {
    display: block;
    font-size: var(--t-md);
    font-weight: 600;
  }
  tr.excluded .total,
  tr.excluded .path {
    color: var(--graphite);
  }
  .status {
    min-width: 170px;
  }
  .reasons {
    list-style: none;
    margin: var(--s-1) 0 0;
    padding: 0;
    display: grid;
    gap: 2px;
    font-size: var(--t-xs);
  }
  .reasons li {
    overflow-wrap: anywhere;
  }
  .rlabel {
    font-weight: 500;
  }
  .run-link {
    display: inline-block;
    margin-top: var(--s-1);
  }
  .more {
    text-align: right;
  }
  .detail-row td {
    background: var(--canvas);
  }
  .why {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--s-5);
    padding: var(--s-2) 0;
  }
  .why h4 {
    font-size: var(--t-sm);
    font-weight: 600;
    margin: 0 0 var(--s-2);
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
    font-size: var(--t-xs);
    margin-bottom: var(--s-2);
  }
  .mini th,
  .mini td {
    padding: 3px var(--s-2) 3px 0;
  }
  .more-row {
    display: flex;
    align-items: center;
    gap: var(--s-3);
    padding-top: var(--s-3);
  }
</style>
