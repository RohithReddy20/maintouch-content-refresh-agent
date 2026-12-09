<script lang="ts">
  import type { Snippet } from "svelte";

  /** One block of the Evals page: a Switzer heading, a one-line lede, optional meta on the right. Separated by a rule. */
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
      <h2 id="{id}-title" tabindex="-1">{title}</h2>
      {#if lede}<p class="lede">{lede}</p>{/if}
    </div>
    {#if meta}<div class="meta">{@render meta()}</div>{/if}
  </header>
  {@render children()}
</section>

<style>
  .block {
    border-top: 1px solid var(--line-strong);
    padding-top: var(--s-6);
    margin-top: var(--s-8);
    min-width: 0;
    scroll-margin-top: var(--s-4);
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: var(--s-2) var(--s-6);
    flex-wrap: wrap;
    margin-bottom: var(--s-5);
  }
  .titles {
    display: grid;
    gap: var(--s-1);
    min-width: 0;
  }
  .lede {
    color: var(--text-2);
    max-width: var(--measure);
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
