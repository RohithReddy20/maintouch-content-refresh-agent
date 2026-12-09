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
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    min-width: 0;
  }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-4);
    padding: var(--s-3) var(--s-4);
    border-bottom: 1px solid var(--line);
  }
  header h2 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  header p {
    margin-top: 2px;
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
