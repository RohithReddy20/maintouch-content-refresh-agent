<script lang="ts">
  import { groupExcluded } from "./aeo";
  import type { AeoSummaryData } from "./types";

  let { summary, brand, brandDomain }: { summary: AeoSummaryData; brand: string; brandDomain: string | null } = $props();

  /** On a phone the lists show this many until expanded, so the matrix stays near the top. */
  const SHORT = 5;

  const total = $derived(summary.overall.okRuns);
  const competitors = $derived(summary.topCompetitors);
  const domains = $derived(summary.topCitedDomains);
  const ownListed = $derived(!!brandDomain && domains.some((d) => d.name === brandDomain));
  const excluded = $derived(summary.excludedNonCompetitors);
  const groups = $derived(groupExcluded(excluded));
  const max = $derived(Math.max(1, total));
  const share = (runs: number) => Math.min(100, (runs / max) * 100);
  let expanded = $state(false);
</script>

<section class="competitors" class:expanded aria-labelledby="competitors-h">
  <header>
    <h2 id="competitors-h">Also named in these answers</h2>
    <p class="note">Competing vendors, by how many of the <span class="num">{total}</span> answers name them.</p>
  </header>

  {#if competitors.length === 0}
    <p class="note">No competing vendor was named in this batch.</p>
  {:else}
    <ol class="bars">
      {#each competitors as c, i (c.name)}
        {@const split = summary.competitorOverlap?.find(row => row.name === c.name)}
        <li data-testid="competitor-item" data-name={c.name} data-count={c.runs} class:extra={i >= SHORT}>
          <span class="name">{c.name}</span>
          <span class="count"><span class="num">{c.runs}</span> of <span class="num">{total}</span></span>
          {#if split}<span class="overlap">{split.together} with {brand} · {split.withoutBrand} without</span>{/if}
          <span class="track" aria-hidden="true"><span class="fill" style:width="{share(c.runs)}%"></span></span>
        </li>
      {/each}
    </ol>
  {/if}

  {#if domains.length > 0}
    <div class="domains-block">
      <h3>Domains in the answers</h3>
      <ol class="domains">
        {#each domains as d, i (d.name)}
          <li class:own={d.name === brandDomain} class:extra={i >= SHORT && d.name !== brandDomain}>
            <span class="name">{d.name}{#if d.name === brandDomain}<span class="flag">Your domain</span>{/if}</span>
            <span class="count"><span class="num">{d.runs}</span> of <span class="num">{total}</span></span>
          </li>
        {/each}
        {#if brandDomain && !ownListed}
          <li class="own">
            <span class="name">{brandDomain}<span class="flag">Your domain{summary.overall.citedRuns === 0 ? ", absent" : ""}</span></span>
            <span class="count"><span class="num">{summary.overall.citedRuns}</span> of <span class="num">{total}</span></span>
          </li>
        {/if}
      </ol>
    </div>
  {/if}

  {#if competitors.length > SHORT || domains.length > SHORT}
    <button type="button" class="more" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      {expanded ? "Show the top 5 only" : `Show all ${competitors.length} competitors and ${domains.length} domains`}
    </button>
  {/if}

  <details class="drawer" data-testid="excluded-drawer">
    <summary>
      <svg class="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M3 1.5L6.5 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.5" />
      </svg>
      Excluded non-competitors <span class="sum"><span class="num">{excluded.length}</span> names</span>
    </summary>
    <p class="note why">
      These names appear in answers but aren't vendors {brand} competes with, so they stay out of the counts above.
    </p>
    {#if excluded.length === 0}
      <p class="note">Nothing was excluded in this batch.</p>
    {:else}
      {#each groups as g (g.category)}
        <div class="group">
          <h4>{g.label}</h4>
          <ul>
            {#each g.items as it (it.name)}
              <li data-category={it.category}><span>{it.name}</span><span class="num">{it.runs}</span></li>
            {/each}
          </ul>
        </div>
      {/each}
    {/if}
  </details>
</section>

<style>
  .overlap { grid-column: 1 / -1; font-size: var(--t-meta); color: var(--text-2); overflow-wrap: anywhere; }
  .competitors {
    display: grid;
    gap: var(--s-4);
    align-content: start;
    min-width: 0;
  }
  header {
    display: grid;
    gap: var(--s-1);
  }
  h2 {
    font-size: var(--t-read);
  }
  h3 {
    font-size: var(--t-ui);
    margin-bottom: var(--s-2);
  }
  .note {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  ol,
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .bars {
    display: grid;
    gap: var(--s-3);
  }
  .bars li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--s-1) var(--s-3);
    align-items: baseline;
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .count {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    white-space: nowrap;
  }
  .count .num:first-child {
    font-size: var(--t-ui);
    font-weight: 600;
    color: var(--ink);
  }
  .track {
    grid-column: 1 / -1;
    height: 3px;
    background: var(--wash-strong);
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--ink);
  }
  .domains li {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--s-3);
    padding: var(--s-1) 0;
    border-bottom: 1px solid var(--line);
  }
  .domains li:last-child {
    border-bottom: 0;
  }
  .domains .own .name {
    font-weight: 600;
  }
  .flag {
    display: inline-block;
    margin-left: var(--s-2);
    padding: 0 6px;
    border: 1px solid var(--ink);
    border-radius: var(--r-1);
    font-size: var(--t-meta);
    line-height: 16px;
    font-weight: 500;
  }
  .more {
    display: none;
    justify-self: start;
    min-height: 44px;
    padding: 0;
    border: 0;
    background: transparent;
    font-weight: 500;
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  .drawer {
    border-top: 1px solid var(--line);
  }
  summary {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    min-height: 44px;
    font-weight: 600;
    cursor: pointer;
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  .chev {
    flex: none;
    color: var(--text-2);
  }
  .drawer[open] .chev {
    transform: rotate(90deg);
  }
  .sum {
    font-size: var(--t-meta);
    font-weight: 400;
    color: var(--text-2);
  }
  .why {
    margin-bottom: var(--s-3);
  }
  .group {
    margin-bottom: var(--s-3);
  }
  .group h4 {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
    margin-bottom: var(--s-1);
  }
  .group li {
    display: flex;
    justify-content: space-between;
    gap: var(--s-2);
    padding: 2px 0;
  }

  /* Full width but not a phone: vendors and domains side by side. */
  @media (min-width: 900px) and (max-width: 1279px) {
    .competitors {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      column-gap: var(--s-8);
    }
    header,
    .more,
    .drawer,
    .competitors > .note {
      grid-column: 1 / -1;
    }
  }
  @media (max-width: 899px) {
    .competitors:not(.expanded) .extra {
      display: none;
    }
    .more {
      display: inline-flex;
      align-items: center;
    }
  }
</style>
