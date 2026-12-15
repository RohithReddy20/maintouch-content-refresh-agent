<script lang="ts">
  import { onDestroy, type Snippet } from "svelte";

  let {
    open = $bindable(false),
    title,
    width = "640px",
    testid,
    onclose,
    onrequestclose,
    children,
    footer,
  }: {
    open?: boolean;
    title: string;
    width?: string;
    testid?: string;
    onclose?: () => void;
    /** For route-controlled dialogs that can decline Escape or the close button. */
    onrequestclose?: () => void;
    children: Snippet;
    footer?: Snippet;
  } = $props();

  const uid = $props.id();
  let dialog = $state<HTMLDialogElement | null>(null);
  let opener: HTMLElement | null = null;

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  });
  onDestroy(() => {
    if (dialog?.open) dialog.close();
    if (opener?.isConnected && document.activeElement === document.body) opener.focus({ preventScroll: true });
  });

  // Keep the content through the 160ms exit so the dialog never fades out empty.
  let rendered = $state(false);
  $effect(() => {
    if (open) {
      rendered = true;
      return;
    }
    const t = setTimeout(() => (rendered = false), 170);
    return () => clearTimeout(t);
  });

  function close() {
    if (onrequestclose) return onrequestclose();
    if (dialog?.open) dialog.close();
    open = false;
    onclose?.();
  }
</script>

<dialog
  bind:this={dialog}
  style:width
  data-testid={testid}
  aria-labelledby="{uid}-title"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
>
  {#if rendered}
    <header>
      <h2 id="{uid}-title">{title}</h2>
      <button class="x" type="button" aria-label="Close" onclick={close}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" /></svg>
      </button>
    </header>
    <div class="content">{@render children()}</div>
    {#if footer}<footer>{@render footer()}</footer>{/if}
  {/if}
</dialog>

<style>
  /* Opens from centre: opacity + scale(.98) over 240ms; closes in 160ms. Height never animates. */
  dialog {
    max-width: calc(100vw - 32px);
    max-height: calc(100dvh - 64px);
    padding: 0;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-2);
    background: var(--surface);
    color: var(--ink);
    box-shadow: var(--z-2);
    opacity: 0;
    transform: scale(0.98);
    overscroll-behavior: contain;
    transition:
      opacity var(--d-exit) var(--ease-out),
      transform var(--d-exit) var(--ease-out),
      overlay var(--d-exit) allow-discrete,
      display var(--d-exit) allow-discrete;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
    opacity: 1;
    transform: none;
    transition:
      opacity var(--d-modal) var(--ease-out),
      transform var(--d-modal) var(--ease-out),
      overlay var(--d-modal) allow-discrete,
      display var(--d-modal) allow-discrete;
  }
  @starting-style {
    dialog[open] {
      opacity: 0;
      transform: scale(0.98);
    }
  }
  dialog::backdrop {
    background: rgb(10 10 10 / 0);
    transition:
      background-color var(--d-exit) var(--ease-out),
      overlay var(--d-exit) allow-discrete,
      display var(--d-exit) allow-discrete;
  }
  dialog[open]::backdrop {
    background: rgb(10 10 10 / 0.32);
    transition:
      background-color var(--d-modal) var(--ease-out),
      overlay var(--d-modal) allow-discrete,
      display var(--d-modal) allow-discrete;
  }
  @starting-style {
    dialog[open]::backdrop {
      background: rgb(10 10 10 / 0);
    }
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-4);
    padding: var(--s-4) var(--s-5);
    border-bottom: 1px solid var(--line);
  }
  header h2 {
    font-family: var(--font-display);
    font-weight: 400;
    font-size: var(--t-title);
    line-height: var(--lh-title);
    letter-spacing: -0.01em;
  }
  .x {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border: 0;
    background: transparent;
    color: var(--text-2);
    border-radius: var(--r-1);
  }
  .x:hover {
    background: var(--wash);
    color: var(--ink);
  }
  @media (pointer: coarse) {
    .x { min-width: 44px; height: 44px; }
  }
  .content {
    padding: var(--s-5);
    overflow: auto;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-5);
    border-top: 1px solid var(--line);
    background: var(--canvas);
  }
  /* Phones: a bottom sheet that slides up from the edge it lives on (300ms, drawer curve). */
  @media (max-width: 639px) {
    dialog {
      width: 100vw !important;
      max-width: 100vw;
      max-height: calc(100dvh - 24px);
      margin: auto 0 0;
      border-radius: var(--r-2) var(--r-2) 0 0;
      border-bottom: 0;
      transform: translateY(100%);
      opacity: 1;
      padding-bottom: env(safe-area-inset-bottom, 0px);
    }
    dialog[open] {
      transform: none;
      transition:
        transform var(--d-sheet) var(--ease-drawer),
        overlay var(--d-sheet) allow-discrete,
        display var(--d-sheet) allow-discrete;
    }
    @starting-style {
      dialog[open] {
        transform: translateY(100%);
      }
    }
    header,
    .content,
    footer {
      padding-left: var(--s-4);
      padding-right: var(--s-4);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    dialog,
    dialog[open] {
      transform: none !important;
    }
  }
</style>
