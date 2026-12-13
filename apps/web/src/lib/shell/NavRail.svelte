<script lang="ts">
  import { plural } from "../format";
  import { NAV_ORDER, router, VIEW_LABELS } from "../router.svelte";
  import { workspace } from "../workspace.svelte";
  import ViewIcon from "./ViewIcon.svelte";
  import Mark from "./Mark.svelte";

  let { onpick, setup }: { onpick: () => void; setup: boolean } = $props();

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
    <span>Content Refresh</span>
  </a>

  <div class="sites">
  <button class="ws" type="button" title="Switch or add a website" aria-haspopup="dialog" onclick={onpick}>
    <span class="site-icon" aria-hidden="true" data-letter={ws?.name.slice(0, 1).toUpperCase() || "+"}></span>
    <span class="ws-line"><strong data-testid="workspace-name">{ws?.name ?? "Choose a website"}</strong>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m2 4 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>
    </span>
    {#if host}<span class="meta muted host">{host}</span>{/if}
    <span class="visually-hidden">Switch or add a website</span>
  </button>
  {#if router.query.setup !== "new"}
    <a class="add" href={router.href(router.view, router.id, { ...router.query, setup: "new" })}><span aria-hidden="true">＋</span> Add website</a>
  {/if}
  </div>

  {#if ws && !setup}
  <ul>
    {#each NAV_ORDER as v (v)}
      <li>
        <a href={router.href(v)} class:on={router.view === v} aria-current={router.view === v ? "page" : undefined} data-testid="nav-{v}">
          <ViewIcon view={v} />
          <span>{VIEW_LABELS[v]}</span>
          {#if v === "inbox" && awaiting}
            <span class="count num" aria-label="{awaiting} awaiting your approval">{awaiting}</span>
          {/if}
        </a>
      </li>
    {/each}
  </ul>
  {/if}

  {#if ws}
    <div class="foot meta">
      <div class="raster" aria-hidden="true">
        {#each Array(216) as _, i}
          {@const x = i % 24}
          {@const y = Math.floor(i / 24)}
          <i style:opacity={Math.max(0, Math.min(1, (y - (4 + Math.sin(x / 3.1) * 2.7) + (i * 37 % 11) / 3) / 6))}></i>
        {/each}
      </div>
      {#if !ws.archivedAt}<a class="settings" href={router.href(router.view, router.id, { ...router.query, settings: "website" })}>
        <svg width="17" height="17" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 5h5m4 0h5M2 13h2m4 0h8M11 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM8 13a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
        Website settings
      </a>{/if}
      <p class="muted num">{plural(ws.pages.total, "page")} · {plural(ws.runs.total, "run")}</p>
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
  .brand { font-size: 16px; letter-spacing: -.035em; }
  .sites { display: grid; gap: 6px; }
  .ws {
    display: grid;
    grid-template-columns: 30px minmax(0, 1fr);
    column-gap: 10px;
    width: 100%;
    text-align: left;
    padding: 10px;
    border-radius: var(--r-2);
    border: 1px solid var(--line);
    background: var(--surface);
    box-shadow: var(--z-1);
  }
  .ws:hover { border-color: var(--line-input); }
  .site-icon {
    grid-row: span 2;
    align-self: center;
    display: grid;
    place-items: center;
    height: 30px;
    background: var(--ink);
    color: var(--surface);
    border-radius: 7px;
    font-weight: 600;
  }
  .site-icon::before { content: attr(data-letter); }
  .ws-line { display: flex; align-items: center; gap: 4px; justify-content: space-between; }
  .ws-line strong, .host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-line svg { flex-shrink: 0; }
  .add, .settings { display: flex; gap: 8px; align-items: center; min-height: 34px; padding-inline: 10px; color: var(--text-2); text-decoration: none; font-size: 13px; }
  .add span { font-size: 18px; }
  ul { list-style: none; margin: 0; padding: 16px 0 0; border-top: 1px solid var(--line); display: grid; gap: 4px; }
  li a {
    display: flex;
    align-items: center;
    gap: 11px;
    min-height: 41px;
    padding: 0 11px;
    border-radius: 8px;
    text-decoration: none;
    color: var(--text-2);
    font-weight: 500;
  }
  li a:hover, .add:hover, .settings:hover { background: var(--wash-strong); color: var(--ink); border-radius: 8px; }
  li a.on { background: var(--ink); color: white; }
  .count {
    margin-left: auto;
    min-width: 20px;
    padding: 0 5px;
    border-radius: 5px;
    background: var(--signal);
    color: var(--ink);
    font-size: var(--t-meta);
    font-weight: 600;
    line-height: 20px;
    text-align: center;
  }
  .foot { margin-top: auto; display: grid; gap: 4px; }
  .foot p { padding-inline: 10px; }
  .settings { font-size: var(--t-ui); font-weight: 500; }
  .raster { display: grid; grid-template-columns: repeat(24, 1fr); gap: 3px; padding: 6px; border-bottom: 1px solid var(--line); }
  .raster i { aspect-ratio: 1; background: var(--signal); }
  @media (max-height: 670px) { .raster { display: none; } }
  @media (max-width: 899px) {
    .sidebar {
      display: none;
    }
  }
</style>
