<script lang="ts">
  import type { Snippet } from "svelte";
  import { reveal } from "../motion";

  /** A folded section: one line saying what's inside (and a summary), expanded on demand. Height snaps; content fades. */
  let {
    title,
    summary,
    open = $bindable(false),
    keepMounted = false,
    testid,
    children,
  }: {
    title: string;
    summary?: Snippet;
    open?: boolean;
    /** Keep the content in the DOM while folded (hidden), e.g. when tests or anchors count what's inside. */
    keepMounted?: boolean;
    testid?: string;
    children: Snippet;
  } = $props();
  const uid = $props.id();
</script>

<section class="disclosure" class:open data-testid={testid}>
  <h3>
    <button type="button" aria-expanded={open} aria-controls="{uid}-body" onclick={() => (open = !open)}>
      <svg class="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.5L6.5 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>
      <span class="t">{title}</span>
      {#if summary}<span class="sum">{@render summary()}</span>{/if}
    </button>
  </h3>
  {#if open}
    <div id="{uid}-body" class="body" in:reveal>
      {@render children()}
    </div>
  {:else if keepMounted}
    <div id="{uid}-body" class="body" hidden>
      {@render children()}
    </div>
  {/if}
</section>

<style>
  .disclosure {
    border-top: 1px solid var(--line);
  }
  h3 {
    font-size: var(--t-ui);
  }
  button {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    width: 100%;
    min-height: 44px;
    padding: var(--s-3) 0;
    border: 0;
    background: transparent;
    text-align: left;
    font-weight: 600;
  }
  @media (hover: hover) and (pointer: fine) {
    button:hover .t {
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
  .open .chev {
    transform: rotate(90deg);
  }
  .sum {
    font-weight: 400;
    font-size: var(--t-meta);
    color: var(--text-2);
    min-width: 0;
  }
  .body {
    padding: 0 0 var(--s-5);
  }
  /* Narrow screens: the summary drops under the title instead of squeezing it into two lines. */
  @media (max-width: 599px) {
    button {
      flex-wrap: wrap;
      row-gap: 2px;
    }
    .sum {
      flex-basis: 100%;
      padding-left: calc(10px + var(--s-2));
    }
  }
</style>
