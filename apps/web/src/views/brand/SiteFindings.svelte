<script lang="ts">
  import { int, plural } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { clusterEvidence } from "./brand-format";
  import ClusterFinding from "./ClusterFinding.svelte";
  import Fold from "./Fold.svelte";
  import OfferFinding from "./OfferFinding.svelte";
  import Section from "./Section.svelte";
  import type { Health } from "./types";

  let { health }: { health: Resource<Health> } = $props();

  const findings = $derived(health.data?.siteFindings ?? null);
  const offer = $derived(findings?.offerCopy ?? null);
  const clusters = $derived(findings?.cannibalizationClusters ?? []);
  // A refresh run colliding with a page is the stronger signal; title overlap alone is a heuristic to check first.
  const runClusters = $derived(clusters.filter((c) => clusterEvidence(c.sources).strength === "run"));
  const titleClusters = $derived(clusters.filter((c) => clusterEvidence(c.sources).strength === "title"));
  const offerAlert = $derived(offer ? health.data?.alerts.find((a) => a.id === offer.id) : undefined);
  const findingErrors = $derived((health.data?.errors ?? []).filter((e) => e.startsWith("site findings")));
</script>

<Section
  id="findings"
  title="Site problems a refresh can't fix"
  lede="Review offer terms and compare pages that may answer the same question. Decisions stay in this workspace."
>
  {#if health.pending}
    <Loading label="Loading site problems" lines={4} />
  {:else if health.error && !health.data}
    <ErrorNotice error={health.error} retry={health.load} />
  {:else if findings}
    {#each findingErrors as e (e)}
      <ErrorNotice error={new Error(`Some site checks didn't finish: ${e}. Retry, or run a new crawl if it keeps failing.`)} retry={health.load} />
    {/each}

    {#if offer}
      <OfferFinding finding={offer} reload={health.load} detectedAt={offerAlert?.detectedAt ?? health.data?.checkedAt} />
    {:else if !findingErrors.length}
      <div class="calm">
        <p class="title">No offer-copy issue flagged</p>
        <p class="muted">This check compares claims in crawled pages with available pricing pages and stored pricing facts.</p>
      </div>
    {/if}

    <div class="clusters">
      <div class="head">
        <h3>Possible topic overlap <span class="muted num">{plural(clusters.length, "group")}</span></h3>
        <p class="muted">
          Compare what readers need from each page. A matching title or draft query alone cannot establish competition.
        </p>
      </div>

      {#if clusters.length === 0}
        <div class="calm">
          <p class="title">No overlapping pages flagged</p>
          <p class="muted">The current crawl and available search queries did not identify an overlap. Crawl newly published pages to include them here.</p>
        </div>
      {:else}
        <div class="list">
          {#if runClusters.length}
            <ul>
              {#each runClusters as c (c.id)}<ClusterFinding cluster={c} />{/each}
            </ul>
          {/if}
          {#if titleClusters.length}
            <div class="more" class:alone={!runClusters.length}>
              <Fold title="{int(titleClusters.length)} more where only titles overlap" open={!runClusters.length}>
                {#snippet summary()}Check they share an intent before you merge anything{/snippet}
                <p class="caveat muted">
                  Pages that use the same title template can cover different topics. Check each pair before deciding whether to merge it.
                </p>
                <ul>
                  {#each titleClusters as c (c.id)}<ClusterFinding cluster={c} />{/each}
                </ul>
              </Fold>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</Section>

<style>
  h3 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  h3 .muted {
    font-weight: 400;
    margin-left: var(--s-1);
  }
  .clusters {
    display: grid;
    gap: var(--s-3);
    min-width: 0;
  }
  .head {
    display: grid;
    gap: 2px;
    max-width: var(--measure);
  }
  .list {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    min-width: 0;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .more {
    padding: 0 var(--s-4);
    border-top: 1px solid var(--line);
  }
  .more.alone {
    border-top: 0;
  }
  .more :global(.fold) {
    border-top: 0;
  }
  .more :global(.fold > .body) {
    margin: 0 calc(-1 * var(--s-4));
    padding-bottom: 0;
  }
  .caveat {
    padding: 0 var(--s-4) var(--s-3);
    max-width: var(--measure);
  }
  .more ul {
    border-top: 1px solid var(--line);
  }
  .calm {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-5);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
</style>
