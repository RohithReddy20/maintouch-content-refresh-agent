<script lang="ts">
  import { router, VIEW_LABELS } from "../router.svelte";
  import { workspace } from "../workspace.svelte";
  import ConnectionIndicator from "./ConnectionIndicator.svelte";
  import Mark from "./Mark.svelte";

  const ws = $derived(workspace.current);
  const live = $derived(ws?.gscMode === "live_oauth");
</script>

<header class="topbar">
  <div class="where">
    <span class="mobile-only"><Mark /></span>
    {#if ws}
      <span class="crumb ws-crumb">{ws.name}</span>
      <span class="sep desktop-only" aria-hidden="true">/</span>
    {/if}
    <span class="crumb view desktop-only">{VIEW_LABELS[router.view]}</span>
  </div>
  <div class="status">
    {#if ws}
      <a
        class="source"
        class:live
        href={router.href("aeo")}
        title={live ? "Rankings use live Google Search Console data" : "Rankings use labelled synthetic Search Console data. Connect GSC in AEO & priorities."}
      >
        <span class="px" aria-hidden="true"></span>
        <span class="desktop-only">Search data:</span>
        {ws.gscModeLabel}
      </a>
    {/if}
    <ConnectionIndicator />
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
</style>
