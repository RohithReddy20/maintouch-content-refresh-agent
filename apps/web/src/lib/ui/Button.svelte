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
  {#if busy}<span class="spin" aria-hidden="true"></span>{/if}
  {@render children()}
</button>

<style>
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: var(--r-sm);
    border: 1px solid transparent;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .md {
    min-height: 32px;
    padding: 0 12px;
    font-size: var(--t-md);
  }
  .sm {
    min-height: 26px;
    padding: 0 9px;
    font-size: var(--t-sm);
  }
  .primary {
    background: var(--act);
    color: #fff;
  }
  .primary:hover:not(:disabled) {
    background: var(--act-hover);
  }
  .secondary {
    background: var(--card);
    border-color: var(--hair-strong);
    color: var(--ink);
  }
  .secondary:hover:not(:disabled) {
    background: var(--wash);
  }
  .ghost {
    background: transparent;
    color: var(--act);
  }
  .ghost:hover:not(:disabled) {
    background: var(--act-tint);
  }
  .danger {
    background: var(--card);
    border-color: var(--bad-line);
    color: var(--bad);
  }
  .danger:hover:not(:disabled) {
    background: var(--bad-tint);
  }
  .btn:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
  .spin {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 2px solid currentColor;
    border-right-color: transparent;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
