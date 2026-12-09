<script lang="ts">
  import { flip } from "svelte/animate";
  import { cubicInOut } from "svelte/easing";
  import { DUR, reducedMotion, rise, sink } from "../motion";
  import { toast } from "../toast.svelte";

  /** Phones keep the decision bar at the bottom, so toasts live at the top there; desktop pins it to the top. */
  const atTop = () => typeof matchMedia === "function" && matchMedia("(max-width: 899px)").matches;
</script>

<!-- Bottom-right on desktop, where the review's decision bar sticks to the top; top-centre on phones, where that bar
     floats above the tab bar. Toasts never cover the decision bar (research-skills.md R8) and enter from the edge they
     live on. -->
<svelte:document onvisibilitychange={() => (document.hidden ? toast.pause() : toast.resume())} />

<div
  class="toasts"
  aria-live="polite"
  role="region"
  aria-label="Notifications"
  onmouseenter={toast.pause}
  onmouseleave={toast.resume}
  onfocusin={toast.pause}
  onfocusout={toast.resume}
>
  {#each toast.items as t (t.id)}
    <div
      class="toast {t.tone}"
      data-testid="toast"
      role={t.tone === "bad" ? "alert" : "status"}
      in:rise={{ y: atTop() ? -16 : 16, duration: DUR.toast }}
      out:sink={{ y: atTop() ? -8 : 8 }}
      animate:flip={{ duration: reducedMotion() ? 0 : DUR.reorder, easing: cubicInOut }}
    >
      <span class="mark" aria-hidden="true"></span>
      <div class="text">
        <p class="head">{t.title}</p>
        {#if t.body}<p class="body">{t.body}</p>{/if}
        {#if t.link}<a href={t.link.href} data-testid="toast-link" onclick={() => toast.dismiss(t.id)}>{t.link.label}</a>{/if}
      </div>
      <button type="button" class="x" aria-label="Dismiss" onclick={() => toast.dismiss(t.id)}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.5" /></svg>
      </button>
    </div>
  {/each}
</div>

<style>
  .toasts {
    position: fixed;
    right: var(--s-5);
    bottom: var(--s-5);
    display: grid;
    gap: var(--s-2);
    z-index: 60;
    width: min(380px, calc(100vw - 32px));
  }
  .toast {
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr) auto;
    gap: var(--s-3);
    align-items: start;
    background: var(--surface);
    border: 1px solid var(--line-strong);
    border-radius: var(--r-2);
    padding: var(--s-3) var(--s-3) var(--s-3) var(--s-4);
    box-shadow: var(--z-2);
  }
  /* One pixel says what kind of news this is: filled ok, hollow review, filled bad, ink info. */
  .mark {
    width: 10px;
    height: 10px;
    margin-top: 5px;
    border-radius: var(--r-px);
    background: var(--ink);
  }
  .ok .mark {
    background: var(--ok-fill);
  }
  .warn .mark {
    background: transparent;
    box-shadow: inset 0 0 0 2px var(--review-ring);
  }
  .bad .mark {
    background: var(--bad-fill);
  }
  .head {
    font-weight: 600;
  }
  .body {
    color: var(--text-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    margin-top: 2px;
  }
  .text {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .text a {
    justify-self: start;
    margin-top: var(--s-1);
    font-weight: 500;
  }
  .x {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: var(--r-1);
    background: transparent;
    color: var(--text-2);
  }
  @media (hover: hover) and (pointer: fine) {
    .x:hover {
      background: var(--wash);
      color: var(--ink);
    }
  }
  @media (max-width: 899px) {
    .toasts {
      right: 50%;
      bottom: auto;
      transform: translateX(50%);
      top: calc(var(--topbar-h) + var(--s-2));
    }
  }
</style>
