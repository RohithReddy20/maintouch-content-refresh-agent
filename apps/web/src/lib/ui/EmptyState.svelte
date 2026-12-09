<script lang="ts">
  import type { Snippet } from "svelte";

  let { title, children }: { title: string; children?: Snippet } = $props();
</script>

<!-- An empty screen is an invitation to act: say what's missing and what to do next. -->
<div class="empty">
  <span class="glyph" aria-hidden="true"><i></i><i></i><i></i></span>
  <p class="title">{title}</p>
  {#if children}<div class="body">{@render children()}</div>{/if}
</div>

<style>
  .empty {
    display: grid;
    justify-items: center;
    gap: var(--s-2);
    padding: var(--s-8) var(--s-4);
    text-align: center;
  }
  .glyph {
    display: inline-flex;
    gap: 3px;
    margin-bottom: var(--s-1);
  }
  .glyph i {
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .title {
    font-family: var(--font-display);
    font-size: var(--t-title);
    line-height: var(--lh-title);
    letter-spacing: -0.01em;
  }
  .body {
    color: var(--text-2);
    max-width: 46ch;
  }
</style>
