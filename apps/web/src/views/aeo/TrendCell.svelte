<script lang="ts">
  import { errorMessage, getPage } from "$lib/api";
  import { int, signedPct } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { change, windowLabel } from "./priority";
  import type { PageGsc } from "./types";

  /**
   * Clicks and impressions, last window against the first, from the page detail (`gsc` on `/pages/:id`). The priorities
   * response has no per-page traffic, so each visible row reads its own page detail once.
   */
  let { ws, pageId, gscMode, onloaded }: { ws: string; pageId: string; gscMode: string; onloaded?: (gsc: PageGsc | null) => void } =
    $props();

  const page = resource((signal) => getPage(ws, pageId, signal));
  $effect(() => {
    page.load();
  });

  const gsc = $derived(page.data ? (page.data.gsc ?? null) : undefined);
  $effect(() => {
    if (gsc !== undefined) onloaded?.(gsc);
  });

  const clicks = $derived(gsc ? change(gsc.firstWindow.clicks, gsc.lastWindow.clicks) : null);
  const impressions = $derived(gsc ? change(gsc.firstWindow.impressions, gsc.lastWindow.impressions) : null);
  const span = $derived(gsc ? `${windowLabel(gsc.lastWindow)} against the four-week average for ${windowLabel(gsc.firstWindow)}` : "");
</script>

{#if page.error && !page.data}
  <span class="quiet" title={errorMessage(page.error)}>Unavailable</span>
{:else if gsc === undefined}
  <span class="quiet" role="status">Loading…</span>
{:else if gsc === null}
  <span class="quiet">No search data</span>
{:else if gsc.comparable === false}
  <span class="quiet">Incomplete weekly data</span>
{:else}
  <div class="trend" title={span}>
    <span class="line">
      <span class="num v">{int(gsc.lastWindow.clicks)}</span>
      <span class="unit">clicks</span>
      <span class="num delta" class:down={clicks !== null && clicks < 0}>{signedPct(clicks, 0)}</span>
    </span>
    <span class="line">
      <span class="num v">{int(gsc.lastWindow.impressions)}</span>
      <span class="unit">impr.</span>
      <span class="num delta" class:down={impressions !== null && impressions < 0}>{signedPct(impressions, 0)}</span>
    </span>
    <span class="visually-hidden">{span}</span>
    {#if gsc.source !== gscMode}<span class="quiet">from {gsc.source === "live_oauth" ? "live rows" : "fixture rows"}</span>{/if}
  </div>
{/if}

<style>
  .quiet {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .trend {
    display: inline-grid;
    gap: 2px;
  }
  .line {
    display: grid;
    grid-template-columns: 3.5rem 3rem 2.75rem;
    align-items: baseline;
    gap: var(--s-1);
  }
  .v {
    text-align: right;
  }
  .unit {
    font-size: var(--t-meta);
    color: var(--text-2);
    text-align: left;
  }
  .delta {
    font-size: var(--t-meta);
    color: var(--text-2);
    text-align: right;
  }
  .delta.down {
    color: var(--ink);
    font-weight: 600;
  }
</style>
