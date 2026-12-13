<script lang="ts">
  import { int, pathOf, shortSha } from "$lib/format";
  import { reveal } from "$lib/motion";
  import { router } from "$lib/router.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { clusterEvidence, matchedFieldLabel } from "./brand-format";
  import StatusMark from "./StatusMark.svelte";
  import type { Cluster } from "./types";

  /** One group of competing pages as a compact row: the query, how many pages, which page to keep, how sure we are. */
  let { cluster }: { cluster: Cluster } = $props();
  const uid = $props.id();

  let open = $state(false);

  const strength = $derived(clusterEvidence(cluster.sources).strength);
  const others = $derived(cluster.urls.filter((u) => u !== cluster.primaryUrl));
  const shared = $derived([...new Set([...cluster.sharedQueries, ...cluster.sharedHeadings])]);
</script>

<li class="cluster" class:open data-testid="finding-cluster" data-cluster-id={cluster.id} data-strength={strength}>
  <button type="button" class="row" aria-expanded={open} aria-controls="{uid}-detail" onclick={() => (open = !open)}>
    <svg class="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"
      ><path d="M3 1.5L6.5 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.5" /></svg
    >
    <span class="topic">“{cluster.topic}”</span>
    <span class="pages num">{int(cluster.urls.length)} pages</span>
    <span class="keep"><span class="muted">Compare</span> {pathOf(cluster.primaryUrl)}</span>
    <span class="how">
      {#if strength === "run"}
        <StatusMark tone="review">Draft query overlap</StatusMark>
      {:else}
        <StatusMark tone="review">Titles overlap only</StatusMark>
      {/if}
    </span>
  </button>

  {#if open}
    <div class="detail" id="{uid}-detail" in:reveal>
      <p class="rec">{cluster.recommendation}</p>
      <dl>
        <div>
          <dt>Compare</dt>
          <dd>
            <ExternalLink href={cluster.primaryUrl}>{pathOf(cluster.primaryUrl)}</ExternalLink>
            <span class="muted">{cluster.primaryBasis}.</span>
          </dd>
        </div>
        {#if others.length}
          <div>
            <dt>Other pages</dt>
            <dd>
              <ul class="links">
                {#each others as url (url)}<li><ExternalLink href={url}>{pathOf(url)}</ExternalLink></li>{/each}
              </ul>
            </dd>
          </div>
        {/if}
        <div>
          <dt>Shared wording</dt>
          <dd>
            <ul class="chips">
              {#each shared as q (q)}<li>{q}</li>{/each}
            </ul>
          </dd>
        </div>
        {#if cluster.observedQueries?.length}
          <div>
            <dt>Shared searches</dt>
            <dd>
              <ul class="links">
                {#each cluster.observedQueries as row (row.query)}
                  <li>“{row.query}” · {row.urls.map(pathOf).join(", ")}</li>
                {/each}
              </ul>
            </dd>
          </div>
        {/if}
        {#if cluster.runIds.length}
          <div>
            <dt>Refresh runs</dt>
            <dd>
              <ul class="links">
                {#each cluster.runIds as id (id)}
                  <li><a href={router.href("inbox", id)}>Run <span class="mono">{shortSha(id, 8)}</span></a></li>
                {/each}
              </ul>
            </dd>
          </div>
        {/if}
        <div>
          <dt>Overlaps</dt>
          <dd>
            <ul class="overlaps">
              {#each cluster.links as l, i (i)}
                <li>
                  {pathOf(l.fromUrl)} overlaps {pathOf(l.toUrl)}: “{l.candidate}” matches its {matchedFieldLabel(l.matchedField)}
                  “{l.matchedText}”. <span class="muted">Similarity <span class="num">{l.similarity.toFixed(2)}</span> of 1.</span>
                </li>
              {/each}
            </ul>
          </dd>
        </div>
      </dl>
    </div>
  {/if}
</li>

<style>
  .cluster {
    min-width: 0;
  }
  .cluster + :global(.cluster) {
    border-top: 1px solid var(--line);
  }
  .row {
    display: grid;
    grid-template-columns: 10px minmax(0, 1.4fr) 64px minmax(0, 1.4fr) 184px;
    align-items: baseline;
    gap: var(--s-1) var(--s-3);
    width: 100%;
    min-height: 44px;
    padding: var(--s-3) var(--s-4);
    border: 0;
    background: transparent;
    text-align: left;
    color: var(--ink);
    transition: background-color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .row:hover {
      background: var(--wash);
    }
  }
  .chev {
    align-self: center;
    color: var(--text-2);
    transition: transform var(--d-enter) var(--ease-out);
  }
  .open .chev {
    transform: rotate(90deg);
  }
  .topic {
    font-weight: 600;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pages {
    color: var(--text-2);
    white-space: nowrap;
  }
  .keep {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail {
    display: grid;
    gap: var(--s-4);
    padding: 0 var(--s-4) var(--s-5) calc(var(--s-4) + 10px + var(--s-3));
  }
  .rec {
    max-width: var(--measure);
  }
  dl {
    display: grid;
    gap: var(--s-3);
    margin: 0;
  }
  dl > div {
    display: grid;
    grid-template-columns: 140px minmax(0, 1fr);
    gap: var(--s-4);
  }
  dt {
    color: var(--text-2);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .links,
  .overlaps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-1);
  }
  .overlaps {
    gap: var(--s-2);
    max-width: var(--measure);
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
    font-size: var(--t-meta);
    line-height: 20px;
    padding: 0 6px;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
  }
  @media (max-width: 899px) {
    .row {
      grid-template-columns: 10px minmax(0, 1fr) auto;
      grid-template-areas:
        "chev topic pages"
        ". keep keep"
        ". how how";
    }
    .chev {
      grid-area: chev;
    }
    .topic {
      grid-area: topic;
    }
    .pages {
      grid-area: pages;
    }
    .keep {
      grid-area: keep;
    }
    .how {
      grid-area: how;
    }
    dl > div {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }
    .detail {
      padding-left: var(--s-4);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .chev {
      transition: none;
    }
  }
</style>
