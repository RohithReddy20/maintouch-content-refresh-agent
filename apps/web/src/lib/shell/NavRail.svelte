<script lang="ts">
  import { NAV_ORDER, router, VIEW_LABELS } from "../router.svelte";
  import { workspace } from "../workspace.svelte";
  import Mark from "./Mark.svelte";

  const ws = $derived(workspace.current);
  const awaiting = $derived(ws?.runs.byState.awaiting_approval ?? 0);
  const host = $derived.by(() => {
    if (!ws) return "";
    try {
      return new URL(ws.siteUrl).host;
    } catch {
      return ws.siteUrl;
    }
  });
</script>

<!-- Desktop sidebar: the desk, the workspace you're working in, then the five views in the order of the job. -->
<nav class="sidebar" aria-label="Views">
  <a class="brand" href={router.href("inbox")}>
    <Mark />
    <span>Refresh desk</span>
  </a>

  <div class="ws">
    {#if workspace.list.length > 1}
      <label class="meta muted" for="ws-select">Workspace</label>
      <select id="ws-select" onchange={(e) => workspace.select(e.currentTarget.value)}>
        {#each workspace.list as w (w.id)}
          <option value={w.id} selected={w.id === workspace.id}>{w.name} · {w.siteUrl.replace(/^https?:\/\//, "")}</option>
        {/each}
      </select>
    {:else if ws}
      <p class="ws-name" data-testid="workspace-name">{ws.name}</p>
      <p class="meta muted">{host}</p>
    {/if}
  </div>

  <ul>
    {#each NAV_ORDER as v (v)}
      <li>
        <a href={router.href(v)} class:on={router.view === v} aria-current={router.view === v ? "page" : undefined} data-testid="nav-{v}">
          <span>{VIEW_LABELS[v]}</span>
          {#if v === "inbox" && awaiting}
            <span class="count num" aria-label="{awaiting} awaiting your approval">{awaiting}</span>
          {/if}
        </a>
      </li>
    {/each}
  </ul>

  {#if ws}
    <div class="foot meta">
      <p class="muted">Content refresh agent</p>
      <p class="muted"><span class="num">{ws.pages.total}</span> pages · <span class="num">{ws.runs.total}</span> runs</p>
    </div>
  {/if}
</nav>

<style>
  .sidebar {
    width: var(--sidebar-w);
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: var(--s-5);
    padding: var(--s-4) var(--s-3);
    border-right: 1px solid var(--line);
    background: var(--canvas);
    overflow-y: auto;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: var(--s-1) var(--s-2);
    font-weight: 600;
    text-decoration: none;
    letter-spacing: -0.01em;
  }
  .ws {
    display: grid;
    gap: 2px;
    padding: var(--s-3) var(--s-2);
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
  }
  .ws select {
    margin-top: var(--s-1);
    width: 100%;
  }
  .ws-name {
    font-weight: 600;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
  }
  li a {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-2);
    min-height: 34px;
    padding: 0 var(--s-2) 0 var(--s-3);
    border-radius: var(--r-1);
    text-decoration: none;
    color: var(--text-2);
    font-weight: 500;
    transition:
      background-color var(--d-hover) var(--ease-out),
      color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    li a:hover {
      background: var(--wash);
      color: var(--ink);
    }
  }
  /* Active: ink text on white with a 2px ink bar. Orange is reserved for "your move". */
  li a.on {
    background: var(--surface);
    color: var(--ink);
    box-shadow: inset 0 0 0 1px var(--line);
  }
  li a.on::before {
    content: "";
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 2px;
    background: var(--ink);
  }
  /* Awaiting your decision: the one orange element in the nav. */
  .count {
    min-width: 20px;
    padding: 0 5px;
    border-radius: var(--r-1);
    background: var(--signal);
    color: var(--ink);
    font-size: var(--t-meta);
    font-weight: 600;
    line-height: 18px;
    text-align: center;
  }
  .foot {
    margin-top: auto;
    display: grid;
    gap: 2px;
    padding: 0 var(--s-2);
  }
  @media (max-width: 899px) {
    .sidebar {
      display: none;
    }
  }
</style>
