<script lang="ts">
  import type { Snippet } from "svelte";

  /** Every view opens the same way: what this is (title), why it matters (one line), what you can do (actions). */
  let { title, lede, actions, meta }: { title: string; lede?: string; actions?: Snippet; meta?: Snippet } = $props();
</script>

<header class="page-header">
  <div class="text">
    <h1 class="display">{title}</h1>
    {#if lede}<p class="lede">{lede}</p>{/if}
    {#if meta}<div class="meta">{@render meta()}</div>{/if}
  </div>
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</header>

<style>
  .page-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--s-4) var(--s-6);
  }
  .text {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  .lede {
    color: var(--text-2);
    max-width: var(--measure);
  }
  .meta {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    align-items: center;
  }
  @media (max-width: 599px) {
    .page-header :global(h1.display) {
      font-size: 1.75rem;
      line-height: 2rem;
    }
  }
</style>
