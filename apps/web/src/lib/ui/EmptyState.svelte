<script lang="ts">
  import type { Snippet } from "svelte";

  let { title, children }: { title: string; children?: Snippet } = $props();
</script>

<div class="empty">
  <p class="title">{title}</p>
  {#if children}<div class="muted small">{@render children()}</div>{/if}
</div>

<style>
  .empty {
    padding: var(--s-6) var(--s-4);
    text-align: center;
    color: var(--graphite);
  }
  .title {
    font-family: var(--font-display);
    font-size: var(--t-lg);
    color: var(--ink);
    margin-bottom: var(--s-1);
  }
</style>
