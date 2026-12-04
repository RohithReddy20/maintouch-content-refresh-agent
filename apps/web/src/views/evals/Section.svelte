<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    id,
    title,
    lede,
    testid,
    meta,
    children,
  }: { id: string; title: string; lede?: string; testid?: string; meta?: Snippet; children: Snippet } = $props();
</script>

<section class="block" {id} aria-labelledby="{id}-title" data-testid={testid}>
  <header>
    <div class="titles">
      <h2 id="{id}-title">{title}</h2>
      {#if lede}<p class="muted lede">{lede}</p>{/if}
    </div>
    {#if meta}<div class="meta small muted">{@render meta()}</div>{/if}
  </header>
  {@render children()}
</section>

<style>
  .block {
    border-top: 1px solid var(--hair-strong);
    padding-top: var(--s-5);
    margin-top: var(--s-8);
    min-width: 0;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: var(--s-4);
    flex-wrap: wrap;
    margin-bottom: var(--s-5);
  }
  h2 {
    font-family: var(--font-display);
    font-weight: 500;
    font-size: var(--t-xl);
    letter-spacing: -0.005em;
  }
  .lede {
    margin-top: var(--s-1);
    max-width: 72ch;
  }
  .meta {
    text-align: right;
  }
</style>
