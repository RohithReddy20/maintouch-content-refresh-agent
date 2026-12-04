<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    id,
    title,
    lede,
    aside,
    children,
  }: { id: string; title: string; lede?: string; aside?: Snippet; children: Snippet } = $props();
</script>

<section class="sec" id="brand-{id}" aria-labelledby="brand-{id}-title">
  <header>
    <h2 id="brand-{id}-title" tabindex="-1">{title}</h2>
    {#if aside}<div class="aside">{@render aside()}</div>{/if}
  </header>
  {#if lede}<p class="lede">{lede}</p>{/if}
  <div class="body">{@render children()}</div>
</section>

<style>
  .sec {
    padding-top: var(--s-7);
    border-top: 1px solid var(--hair-strong);
    scroll-margin-top: var(--s-4);
    min-width: 0;
  }
  header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--s-4);
    flex-wrap: wrap;
  }
  h2:focus {
    outline: none;
    box-shadow: none;
  }
  h2 {
    font-size: var(--t-xl);
    font-weight: 600;
    letter-spacing: -0.005em;
  }
  .aside {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  .lede {
    margin-top: var(--s-1);
    color: var(--graphite);
    max-width: 72ch;
  }
  .body {
    margin-top: var(--s-5);
    display: grid;
    gap: var(--s-6);
    min-width: 0;
  }
</style>
