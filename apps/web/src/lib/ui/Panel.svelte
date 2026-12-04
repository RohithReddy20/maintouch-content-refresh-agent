<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    title,
    subtitle,
    actions,
    flush = false,
    testid,
    children,
  }: { title?: string; subtitle?: string; actions?: Snippet; flush?: boolean; testid?: string; children: Snippet } = $props();
</script>

<section class="panel" data-testid={testid}>
  {#if title || actions}
    <header>
      <div>
        {#if title}<h2>{title}</h2>{/if}
        {#if subtitle}<p class="muted small">{subtitle}</p>{/if}
      </div>
      {#if actions}<div class="actions">{@render actions()}</div>{/if}
    </header>
  {/if}
  <div class:body={!flush}>{@render children()}</div>
</section>

<style>
  .panel {
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-md);
    min-width: 0;
  }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--s-4);
    padding: var(--s-3) var(--s-4);
    border-bottom: 1px solid var(--hair);
  }
  header h2 {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .actions {
    display: flex;
    gap: var(--s-2);
    align-items: center;
    flex-wrap: wrap;
  }
  .body {
    padding: var(--s-4);
  }
</style>
