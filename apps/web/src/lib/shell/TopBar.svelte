<script lang="ts">
  import Badge from "../ui/Badge.svelte";
  import { pathOf } from "../format";
  import { workspace } from "../workspace.svelte";
  import ConnectionIndicator from "./ConnectionIndicator.svelte";

  const ws = $derived(workspace.current);
  const host = $derived.by(() => {
    if (!ws) return "";
    try {
      const u = new URL(ws.siteUrl);
      return u.host + (u.search ? pathOf(ws.siteUrl) + u.search : "");
    } catch {
      return ws.siteUrl;
    }
  });
</script>

<header class="topbar">
  <div class="ws">
    {#if workspace.list.length > 1}
      <label class="visually-hidden" for="ws-select">Workspace</label>
      <select id="ws-select" onchange={(e) => workspace.select(e.currentTarget.value)}>
        {#each workspace.list as w (w.id)}
          <option value={w.id} selected={w.id === workspace.id}>{w.name} ({w.siteUrl})</option>
        {/each}
      </select>
    {/if}
    {#if ws}
      <span class="name" data-testid="workspace-name">{ws.name}</span>
      <span class="host muted small">{host}</span>
    {/if}
  </div>
  <div class="status">
    {#if ws}
      <Badge tone={ws.gscMode === "live_oauth" ? "ok" : "warn"} title="Where search-performance data comes from">
        GSC: {ws.gscModeLabel}
      </Badge>
      {#if ws.runs.byState.awaiting_approval}
        <span class="small muted"><span class="num">{ws.runs.byState.awaiting_approval}</span> awaiting approval</span>
      {/if}
    {/if}
    <ConnectionIndicator />
  </div>
</header>

<style>
  .topbar {
    height: var(--topbar-h);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-4);
    padding: 0 var(--s-5);
    border-bottom: 1px solid var(--hair);
    background: var(--card);
  }
  .ws {
    display: flex;
    align-items: baseline;
    gap: var(--s-3);
    min-width: 0;
    flex-wrap: nowrap;
    overflow: hidden;
  }
  .ws select {
    max-width: 260px;
    align-self: center;
  }
  .name {
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: var(--t-xl);
    font-weight: 500;
  }
  .host {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status {
    display: flex;
    align-items: center;
    gap: var(--s-4);
    flex-shrink: 0;
  }
  @media (max-width: 640px) {
    .topbar {
      padding: 0 var(--s-3);
    }
    .host,
    .status :global(.badge) {
      display: none;
    }
  }
</style>
