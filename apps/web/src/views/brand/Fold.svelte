<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * `$lib/ui/Disclosure` drawn on a native <details>, for folded content that must stay in the DOM while closed
   * (the e2e counts every cannibalization cluster, and find-in-page should reach them). Height snaps; the content
   * fades in with a 4px drop, transform and opacity only.
   */
  let { title, open = false, summary, children }: { title: string; open?: boolean; summary?: Snippet; children: Snippet } = $props();
</script>

<details class="fold" {open}>
  <summary>
    <svg class="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"
      ><path d="M3 1.5L6.5 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.5" /></svg
    >
    <span class="t">{title}</span>
    {#if summary}<span class="sum">{@render summary()}</span>{/if}
  </summary>
  <div class="body">{@render children()}</div>
</details>

<style>
  .fold {
    border-top: 1px solid var(--line);
  }
  summary {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 2px var(--s-2);
    min-height: 44px;
    padding: var(--s-3) 0;
    list-style: none;
    font-weight: 600;
    cursor: pointer;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  @media (hover: hover) and (pointer: fine) {
    summary:hover .t {
      text-decoration: underline;
      text-decoration-color: var(--line-strong);
      text-underline-offset: 3px;
    }
  }
  .chev {
    flex-shrink: 0;
    align-self: center;
    color: var(--text-2);
    transition: transform var(--d-enter) var(--ease-out);
  }
  .fold[open] .chev {
    transform: rotate(90deg);
  }
  .sum {
    font-weight: 400;
    font-size: var(--t-meta);
    color: var(--text-2);
    min-width: 0;
  }
  .body {
    padding: 0 0 var(--s-4);
  }
  .fold[open] .body {
    animation: fold-in var(--d-enter) var(--ease-out);
  }
  @keyframes fold-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .chev {
      transition: none;
    }
    .fold[open] .body {
      animation: fold-fade 100ms linear;
    }
  }
  @keyframes fold-fade {
    from {
      opacity: 0;
    }
  }
</style>
