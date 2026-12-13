<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  type Variant = "primary" | "secondary" | "ghost" | "danger";
  let {
    variant = "secondary",
    size = "md",
    busy = false,
    type = "button",
    disabled,
    children,
    ...rest
  }: HTMLButtonAttributes & { variant?: Variant; size?: "sm" | "md"; busy?: boolean; children: Snippet } = $props();
</script>

<button {type} class="btn {variant} {size}" disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
  {#if busy}<span class="spin" aria-hidden="true"><i></i><i></i><i></i></span>{/if}
  {@render children()}
</button>

<style>
  /* Keycap press: a 1px darker bottom edge that collapses on :active. Hover shifts one step; nothing lifts. */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: var(--r-1);
    border: 1px solid transparent;
    font-weight: 500;
    white-space: nowrap;
    user-select: none;
    box-shadow: var(--keycap);
    transition:
      background-color var(--d-hover) var(--ease-out),
      border-color var(--d-hover) var(--ease-out),
      box-shadow var(--d-press) var(--ease-out),
      transform var(--d-press) var(--ease-out);
  }
  /* Press: the keycap edge collapses and the button gives by 3% (kept under reduced motion: it answers a touch). */
  .btn:active:not(:disabled) {
    transform: translateY(1px) scale(0.985);
    box-shadow: none;
  }
  .md {
    min-height: 36px;
    padding: 0 12px;
    font-size: var(--t-ui);
  }
  .sm {
    min-height: 30px;
    padding: 0 8px;
    font-size: var(--t-meta);
  }
  @media (pointer: coarse) {
    .md, .sm {
      min-height: 44px;
    }
  }
  /* Your move: orange fill, ink text (6.7:1; white would be 2.9:1). */
  .primary {
    background: var(--signal);
    border-color: var(--signal);
    color: var(--ink);
    box-shadow: inset 0 -2px 0 rgb(108 42 0 / 0.28);
    font-weight: 600;
  }
  .primary:hover:not(:disabled) {
    background: var(--signal-press);
    border-color: var(--signal-press);
  }
  .secondary {
    background: var(--surface);
    border-color: var(--line-strong);
    color: var(--ink);
  }
  @media (hover: hover) and (pointer: fine) {
    .secondary:hover:not(:disabled),
    .ghost:hover:not(:disabled) {
      background: var(--wash);
    }
    .danger:hover:not(:disabled) {
      background: var(--bad-tint);
    }
  }
  .ghost {
    background: transparent;
    color: var(--ink);
    box-shadow: none;
  }
  .danger {
    background: var(--surface);
    border-color: var(--bad-line);
    color: var(--bad);
  }
  .btn:disabled {
    opacity: 0.45;
    box-shadow: none;
  }
  .btn[aria-busy="true"] {
    opacity: 1;
  }
  /* Busy: three pixels lighting in turn (the brand's pixel motif at 4px). */
  /* Nothing for waits under 300ms, then the stepper (research-skills.md R21). */
  .spin {
    display: inline-flex;
    gap: 2px;
    opacity: 0;
    animation: show 1ms 300ms forwards;
  }
  @keyframes show {
    to {
      opacity: 1;
    }
  }
  .spin i {
    width: 4px;
    height: 4px;
    background: currentColor;
    opacity: 0.25;
    animation: step 900ms steps(1, end) infinite;
  }
  .spin i:nth-child(2) {
    animation-delay: 300ms;
  }
  .spin i:nth-child(3) {
    animation-delay: 600ms;
  }
  @media (prefers-reduced-motion: reduce) {
    .spin i {
      animation: none;
      opacity: 0.6;
    }
  }
  @keyframes step {
    0%,
    33% {
      opacity: 1;
    }
    34%,
    100% {
      opacity: 0.25;
    }
  }
</style>
