<script lang="ts">
  import type { Snippet } from "svelte";

  /** One section of the page: a Switzer 600 heading (never the display face), an optional count, a one-line lede. */
  let {
    id,
    title,
    lede,
    count,
    aside,
    children,
  }: { id: string; title: string; lede?: string; count?: Snippet; aside?: Snippet; children: Snippet } = $props();
</script>

<section class="sec" id="brand-{id}" aria-labelledby="brand-{id}-title">
  <header>
    <h2 id="brand-{id}-title" tabindex="-1">
      {title}{#if count}<span class="count">{@render count()}</span>{/if}
    </h2>
    {#if aside}<div class="aside">{@render aside()}</div>{/if}
  </header>
  {#if lede}<p class="lede">{lede}</p>{/if}
  <div class="body">{@render children()}</div>
</section>

<style>
  .sec {
    padding-top: var(--s-7);
    border-top: 1px solid var(--line);
    scroll-margin-top: var(--s-4);
    min-width: 0;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-2) var(--s-4);
    flex-wrap: wrap;
  }
  h2 {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-read);
    font-weight: 600;
    line-height: var(--lh-ui);
  }
  .count {
    display: inline-flex;
    font-weight: 500;
  }
  .aside {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
  }
  .lede {
    margin-top: var(--s-1);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .body {
    margin-top: var(--s-5);
    display: grid;
    gap: var(--s-6);
    min-width: 0;
  }
</style>
