<script lang="ts">
  import { int, pathOf, shortSha } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { clusterEvidence, clusterSourceLabel, matchedFieldLabel } from "./brand-format";
  import type { Cluster } from "./types";

  let { cluster }: { cluster: Cluster } = $props();

  const CHIPS_FIRST = 4;
  let showAllShared = $state(false);

  const strength = $derived(clusterEvidence(cluster.sources).strength);
  const others = $derived(cluster.urls.filter((u) => u !== cluster.primaryUrl));
  const shared = $derived([...new Set([...cluster.sharedQueries, ...cluster.sharedHeadings])]);
  const shownShared = $derived(showAllShared ? shared : shared.slice(0, CHIPS_FIRST));
</script>

<article class="cluster" data-testid="finding-cluster" data-cluster-id={cluster.id} data-strength={strength}>
  <header>
    <h4><span class="topic">“{cluster.topic}”</span> <span class="muted small">{int(cluster.urls.length)} pages</span></h4>
    <div class="sources">
      {#each cluster.sources as s (s)}
        <Badge tone="neutral">{clusterSourceLabel(s)}</Badge>
      {/each}
    </div>
  </header>

  <dl class="facts small">
    <dt>Keep</dt>
    <dd>
      <ExternalLink href={cluster.primaryUrl}>{pathOf(cluster.primaryUrl)}</ExternalLink>
      <span class="muted"> Basis: {cluster.primaryBasis}</span>
    </dd>
    {#if others.length}
      <dt>Competing</dt>
      <dd class="links">
        {#each others as url (url)}<ExternalLink href={url}>{pathOf(url)}</ExternalLink>{/each}
      </dd>
    {/if}
    <dt>Shared</dt>
    <dd>
      <ul class="chips">
        {#each shownShared as q (q)}<li>{q}</li>{/each}
        {#if shared.length > CHIPS_FIRST}
          <li class="toggle">
            <button type="button" aria-expanded={showAllShared} onclick={() => (showAllShared = !showAllShared)}>
              {showAllShared ? "Show fewer" : `${int(shared.length - CHIPS_FIRST)} more`}
            </button>
          </li>
        {/if}
      </ul>
    </dd>
    {#if cluster.runIds.length}
      <dt>Runs</dt>
      <dd>
        {#each cluster.runIds as id, i (id)}{i > 0 ? ", " : ""}<a href={router.href("inbox", id)}>run <span class="num">{shortSha(id, 8)}</span></a>{/each}
      </dd>
    {/if}
  </dl>

  <details>
    <summary class="small">Recommendation and overlap evidence</summary>
    <p class="prose small rec">{cluster.recommendation}</p>
    <div class="table-wrap">
      <table class="data">
        <thead>
          <tr>
            <th scope="col">Page</th>
            <th scope="col">Overlaps with</th>
            <th scope="col">Its query or title</th>
            <th scope="col">Matched</th>
            <th scope="col" class="r">Similarity</th>
          </tr>
        </thead>
        <tbody>
          {#each cluster.links as l, i (i)}
            <tr>
              <td>{pathOf(l.fromUrl)}</td>
              <td>{pathOf(l.toUrl)}</td>
              <td>{l.candidate}</td>
              <td><span class="muted">{matchedFieldLabel(l.matchedField)}:</span> {l.matchedText}</td>
              <td class="r num">{l.similarity.toFixed(2)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </details>
</article>

<style>
  .cluster {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-4) 0;
    border-top: 1px solid var(--hair);
    min-width: 0;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  h4 {
    font-size: var(--t-md);
    font-weight: 400;
  }
  .topic {
    font-weight: 600;
  }
  .sources {
    display: flex;
    gap: var(--s-1);
  }
  .facts {
    display: grid;
    grid-template-columns: 88px minmax(0, 1fr);
    gap: 4px var(--s-3);
    margin: 0;
  }
  dt {
    color: var(--graphite);
  }
  dd {
    margin: 0;
    min-width: 0;
  }
  .links {
    display: flex;
    flex-wrap: wrap;
    gap: 2px var(--s-3);
  }
  .chips {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1);
  }
  .chips li {
    font-size: var(--t-xs);
    padding: 0 7px;
    border: 1px solid var(--hair-strong);
    border-radius: var(--r-sm);
    background: var(--card);
    color: var(--ink);
    line-height: 20px;
  }
  .chips li.toggle {
    border-color: transparent;
    background: transparent;
    padding: 0;
  }
  .toggle button {
    border: 0;
    background: transparent;
    padding: 0 4px;
    color: var(--act);
    cursor: pointer;
    font-size: var(--t-xs);
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
  }
  .rec {
    margin: var(--s-2) 0 var(--s-3);
  }
  .table-wrap {
    overflow-x: auto;
  }
</style>
