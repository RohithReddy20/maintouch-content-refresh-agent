<script lang="ts">
  import { router, VIEW_LABELS } from "../router.svelte";
  import { workspace } from "../workspace.svelte";
  import ConnectionIndicator from "./ConnectionIndicator.svelte";
  import Mark from "./Mark.svelte";

  let { onpick, hasSites, setup }: { onpick: () => void; hasSites: boolean; setup: boolean } = $props();

  const ws = $derived(workspace.current);
  const liveMode = $derived(ws?.gscMode === "live_oauth");
  const source = $derived.by(() => {
    if (!liveMode) return ws?.gsc.hasRows === false
      ? { label: "No search data", short: "No data" }
      : { label: "Sample search data", short: "Sample data" };
    if (!ws?.gsc.connected) return { label: "Connect Search Console", short: "Connect GSC" };
    if (!ws.gsc.lastSyncAt) return { label: "Awaiting sync", short: "Awaiting sync" };
    if (ws.gsc.currentBatch === false) return { label: "Search sync needed", short: "Sync needed" };
    if (ws.gsc.hasRows === false) return { label: "No search rows", short: "No rows" };
    return { label: "Live Search Console", short: "Live search", synced: true };
  });
</script>

<header class="topbar">
  <div class="where">
    {#if !hasSites}
      <Mark /><strong>Content Refresh</strong>
    {:else}
      <button class="mobile-only switch" type="button" aria-label={`${ws?.name ?? "Websites"} · Switch or add a website`} title="Switch or add a website" aria-haspopup="dialog" onclick={onpick}>
        <Mark /><span class="crumb">{ws?.name ?? "Websites"}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m2 4 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>
      </button>
      {#if ws}
        <span class="crumb ws-crumb desktop-only">{ws.name}</span>
        <span class="sep desktop-only" aria-hidden="true">/</span>
      {/if}
      <span class="crumb view desktop-only">{ws?.archivedAt ? "Archived" : setup ? "Website setup" : VIEW_LABELS[router.view]}</span>
    {/if}
  </div>
  <div class="status">
    {#if ws && !setup}
      <a
        class="source"
        class:live={source.synced}
        href={router.href("aeo", null, { section: "priorities", source: "open" })}
        title={liveMode ? "Manage the Google Search Console connection for this website" : "Manage sample data and Google Search Console for this website"}
      >
        <span class="px" aria-hidden="true"></span>
        <span class="source-full">{source.label}</span>
        <span class="source-short">{source.short}</span>
      </a>
    {/if}
    {#if ws}<ConnectionIndicator compact={!setup} />{/if}
  </div>
</header>

<style>
  .topbar {
    height: var(--topbar-h);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-4);
    padding: 0 var(--s-5);
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .where {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    min-width: 0;
    white-space: nowrap;
  }
  .switch { min-width: 0; align-items: center; gap: var(--s-2); min-height: 44px; padding: 0; border: 0; background: transparent; font-weight: 600; }
  .switch svg { flex-shrink: 0; }
  .crumb {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ws-crumb {
    color: var(--text-2);
  }
  .view {
    font-weight: 600;
  }
  .sep {
    color: var(--line-strong);
  }
  .status {
    display: flex;
    align-items: center;
    gap: var(--s-4);
    flex-shrink: 0;
  }
  .source {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-meta);
    color: var(--text-2);
    text-decoration: none;
  }
  .source:hover {
    color: var(--ink);
  }
  /* Synthetic data needs a human look (hollow ochre); live data is fine (filled green). */
  .px {
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .live .px {
    box-shadow: none;
    background: var(--ok-fill);
  }
  .mobile-only {
    display: none;
  }
  .source-short { display: none; }
  @media (max-width: 520px) {
    .source-full { display: none; }
    .source-short { display: inline; }
    .status { gap: var(--s-2); }
  }
  @media (max-width: 899px) {
    .topbar {
      padding: 0 var(--s-4);
    }
    .mobile-only {
      display: inline-flex;
    }
    .desktop-only {
      display: none;
    }
    .ws-crumb {
      color: var(--ink);
      font-weight: 600;
    }
  }
  .status .source {
    border-radius: var(--r-1);
    background: var(--canvas);
    border: 1px solid var(--line);
    padding: 5px 9px;
    color: var(--text-2);
    text-decoration: none;
  }
  .status .source:hover { border-color: var(--line-input); }
  @media(max-width: 480px) {
    .status .source { padding: 4px 6px; }
    .status { gap: 8px; }
    .switch { min-height: 44px; }
  }
</style>
