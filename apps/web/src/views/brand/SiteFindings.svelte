<script lang="ts">
  import { int, plural } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { clusterEvidence } from "./brand-format";
  import ClusterFinding from "./ClusterFinding.svelte";
  import OfferFinding from "./OfferFinding.svelte";
  import Section from "./Section.svelte";
  import type { Health } from "./types";

  let { health }: { health: Resource<Health> } = $props();

  const findings = $derived(health.data?.siteFindings ?? null);
  const offer = $derived(findings?.offerCopy ?? null);
  const clusters = $derived(findings?.cannibalizationClusters ?? []);
  const runClusters = $derived(clusters.filter((c) => clusterEvidence(c.sources).strength === "run"));
  const titleClusters = $derived(clusters.filter((c) => clusterEvidence(c.sources).strength === "title"));
  const offerAlert = $derived(offer ? health.data?.alerts.find((a) => a.id === offer.id) : undefined);
  const findingErrors = $derived((health.data?.errors ?? []).filter((e) => e.startsWith("site findings")));
</script>

<Section
  id="findings"
  title="Site findings"
  lede="Problems that span many pages. A per-page refresh can't fix them, so each one goes to an owner as a single decision."
>
  {#if health.pending}
    <Loading label="Loading site findings" lines={4} />
  {:else if health.error && !health.data}
    <ErrorNotice error={health.error} retry={health.load} />
  {:else if findings}
    {#each findingErrors as e (e)}
      <ErrorNotice error={new Error(`Some findings couldn't be computed: ${e}`)} retry={health.load} />
    {/each}

    {#if offer}
      <OfferFinding finding={offer} detectedAt={offerAlert?.detectedAt ?? health.data?.checkedAt} />
    {:else if !findingErrors.length}
      <EmptyState title="Offer copy matches the pricing page">
        No page advertises an offer that the pricing page and pricing facts don't support.
      </EmptyState>
    {/if}

    <div class="clusters">
      <div class="head">
        <h3>Cannibalization clusters <span class="num muted">{int(clusters.length)}</span></h3>
        <p class="muted small">
          Pages that compete for the same query. Each cluster is a consolidate or re-target decision for the content owner.
        </p>
      </div>

      {#if clusters.length}
        <aside class="note" aria-label="How to read clusters">
          <p>
            <strong>These are heuristics to decide on, not confirmed defects.</strong>
            They come from overlapping titles, headings and target queries, so a shared title template can make two unrelated pages look like
            one topic. Reviewing the clusters on the seeded site found one known false positive of exactly this kind: reviews of two different
            products written from the same title template. A cluster backed by a refresh run's query conflict is the stronger signal. Check a
            title-only cluster before you merge or redirect anything.
          </p>
        </aside>

        {#if runClusters.length}
          <div class="group">
            <h4 class="group-title">From refresh-run conflicts <span class="num">{int(runClusters.length)}</span></h4>
            <p class="group-note small muted">{clusterEvidence(["run_target_query"]).note}</p>
            {#each runClusters as c (c.id)}
              <ClusterFinding cluster={c} />
            {/each}
          </div>
        {/if}
        {#if titleClusters.length}
          <div class="group">
            <h4 class="group-title">From title and heading overlap only <span class="num">{int(titleClusters.length)}</span></h4>
            <p class="group-note small muted">{clusterEvidence(["page_title_overlap"]).note}</p>
            {#each titleClusters as c (c.id)}
              <ClusterFinding cluster={c} />
            {/each}
          </div>
        {/if}
      {:else}
        <EmptyState title="No competing pages found">
          No two pages share a target query or title closely enough to compete. Run a crawl after publishing new pages to check again.
        </EmptyState>
      {/if}
    </div>
    <p class="xsmall faint">
      {plural(clusters.length + (offer ? 1 : 0), "finding")} from deterministic checks on the latest crawl, no LLM involved.
    </p>
  {/if}
</Section>

<style>
  .clusters {
    display: grid;
    gap: var(--s-4);
  }
  .head {
    display: grid;
    gap: 2px;
  }
  h3 {
    font-size: var(--t-lg);
  }
  .note {
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--hair);
    border-left: 3px solid var(--hair-strong);
    border-radius: var(--r-sm);
    background: var(--wash);
    font-size: var(--t-sm);
    max-width: 88ch;
  }
  .group {
    display: grid;
  }
  .group + .group {
    margin-top: var(--s-5);
  }
  .group-title {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .group-note {
    padding-bottom: var(--s-2);
  }
</style>
