<script lang="ts">
  import { groupExcluded } from "./aeo";
  import type { AeoSummaryData } from "./types";

  let { summary, brand, brandDomain }: { summary: AeoSummaryData; brand: string; brandDomain: string | null } = $props();

  const total = $derived(summary.overall.okRuns);
  const competitors = $derived(summary.topCompetitors);
  const domains = $derived(summary.topCitedDomains);
  const excluded = $derived(summary.excludedNonCompetitors);
  const groups = $derived(groupExcluded(excluded));
  const share = (runs: number) => (total > 0 ? Math.min(100, (runs / total) * 100) : 0);
</script>

<section class="competitors" aria-labelledby="competitors-h">
  <header>
    <h2 id="competitors-h">Named instead of {brand}</h2>
    <p class="small muted">Competing vendors, by answers that name them (of <span class="num">{total}</span>).</p>
  </header>

  {#if competitors.length === 0}
    <p class="small muted empty">No competing vendor was named in this batch.</p>
  {:else}
    <ol class="bars">
      {#each competitors as c (c.name)}
        <li data-testid="competitor-item" data-name={c.name} data-count={c.runs}>
          <span class="name">{c.name}</span>
          <span class="count num">{c.runs}</span>
          <span class="track" aria-hidden="true"><span class="fill" style:width="{share(c.runs)}%"></span></span>
        </li>
      {/each}
    </ol>
  {/if}

  {#if domains.length > 0}
    <h3 class="sub">Most-cited domains</h3>
    <ol class="domains small">
      {#each domains as d (d.name)}
        <li><code>{d.name}</code><span class="num">{d.runs}</span></li>
      {/each}
      {#if brandDomain && !domains.some((d) => d.name === brandDomain)}
        <li class:own={summary.overall.citedRuns === 0}><code>{brandDomain}</code><span class="num">{summary.overall.citedRuns}</span></li>
      {/if}
    </ol>
  {/if}

  <details class="drawer" data-testid="excluded-drawer">
    <summary><span class="chev" aria-hidden="true"></span>Excluded non-competitors <span class="num muted">{excluded.length}</span></summary>
    <p class="small muted why">
      These names appear in answers but aren't vendors {brand} competes with, so they stay out of the competitor counts above.
    </p>
    {#if excluded.length === 0}
      <p class="small muted">Nothing was excluded in this batch.</p>
    {:else}
      {#each groups as g (g.category)}
        <div class="group">
          <h4 class="xsmall">{g.label}</h4>
          <ul>
            {#each g.items as it (it.name)}
              <li data-category={it.category}><span>{it.name}</span><span class="num muted">{it.runs}</span></li>
            {/each}
          </ul>
        </div>
      {/each}
    {/if}
  </details>
</section>

<style>
  .competitors {
    display: grid;
    gap: var(--s-3);
    align-content: start;
  }
  header {
    display: grid;
    gap: 2px;
  }
  h2 {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .empty {
    padding: var(--s-2) 0;
  }
  ol,
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .bars {
    display: grid;
    gap: var(--s-2);
  }
  .bars li {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 3px var(--s-2);
    align-items: baseline;
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .count {
    font-weight: 600;
  }
  .track {
    grid-column: 1 / -1;
    height: 4px;
    background: var(--wash-strong);
    border-radius: 2px;
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--graphite);
  }
  .sub {
    font-size: var(--t-sm);
    font-weight: 600;
    margin-top: var(--s-2);
  }
  .domains {
    display: grid;
    gap: 2px;
  }
  .domains li {
    display: flex;
    justify-content: space-between;
    gap: var(--s-2);
    padding: 2px 0;
    border-bottom: 1px solid var(--hair);
  }
  .domains li:last-child {
    border-bottom: 0;
  }
  .domains .own code,
  .domains .own .num {
    color: var(--bad);
  }
  .drawer {
    border-top: 1px solid var(--hair);
    padding-top: var(--s-3);
    margin-top: var(--s-2);
  }
  summary {
    cursor: pointer;
    font-size: var(--t-sm);
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: var(--s-2);
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  .chev {
    width: 7px;
    height: 7px;
    border-right: 1.5px solid var(--graphite);
    border-bottom: 1.5px solid var(--graphite);
    transform: rotate(-45deg);
    transition: transform 120ms ease;
  }
  .drawer[open] .chev {
    transform: rotate(45deg);
  }
  .why {
    margin: var(--s-2) 0 var(--s-3);
  }
  .group {
    margin-bottom: var(--s-3);
  }
  .group h4 {
    font-weight: 500;
    color: var(--graphite);
    margin-bottom: var(--s-1);
  }
  .group li {
    display: flex;
    justify-content: space-between;
    gap: var(--s-2);
    font-size: var(--t-sm);
    padding: 1px 0;
  }
</style>
