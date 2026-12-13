<script lang="ts">
  import { NAV_ORDER, router, VIEW_SHORT } from "../router.svelte";
  import { workspace } from "../workspace.svelte";

  const awaiting = $derived(workspace.current?.runs.byState.awaiting_approval ?? 0);

  import ViewIcon from "./ViewIcon.svelte";
</script>

<!-- Phones: the five views as a bottom tab bar (56px + safe area). -->
<nav class="tabbar" aria-label="Views">
  {#each NAV_ORDER as v (v)}
    <a href={router.href(v)} class:on={router.view === v} aria-current={router.view === v ? "page" : undefined} data-testid="tab-{v}">
      <span class="icon">
        <ViewIcon view={v} />
        {#if v === "inbox" && awaiting}<span class="count num" aria-label="{awaiting} awaiting">{awaiting}</span>{/if}
      </span>
      <span class="label">{VIEW_SHORT[v]}</span>
    </a>
  {/each}
</nav>

<style>
  .tabbar {
    display: none;
  }
  @media (max-width: 899px) {
    .tabbar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 40;
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      height: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px));
      padding-bottom: env(safe-area-inset-bottom, 0px);
      background: var(--surface);
      border-top: 1px solid var(--line);
    }
    a {
      display: grid;
      justify-items: center;
      align-content: center;
      gap: 3px;
      min-height: 44px;
      text-decoration: none;
      color: var(--text-2);
      font-size: var(--t-meta);
      font-weight: 500;
    }
    a.on {
      color: var(--ink);
    }
    a.on .icon::after {
      content: "";
      position: absolute;
      left: 50%;
      bottom: -5px;
      width: 4px;
      height: 4px;
      margin-left: -2px;
      background: var(--ink);
    }
    .icon {
      position: relative;
      display: grid;
      place-items: center;
    }
    .count {
      position: absolute;
      top: -6px;
      left: 12px;
      min-width: 16px;
      padding: 0 4px;
      border-radius: var(--r-1);
      background: var(--signal);
      color: var(--ink);
      font-size: var(--t-meta);
      font-weight: 600;
      line-height: 16px;
      text-align: center;
    }
  }
</style>
