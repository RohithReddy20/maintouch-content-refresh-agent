<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    open = $bindable(false),
    title,
    width = "640px",
    testid,
    onclose,
    children,
    footer,
  }: {
    open?: boolean;
    title: string;
    width?: string;
    testid?: string;
    onclose?: () => void;
    children: Snippet;
    footer?: Snippet;
  } = $props();

  const uid = $props.id();
  let dialog = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  });

  function close() {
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
  {#if open}
    <header>
      <h2 id="{uid}-title">{title}</h2>
      <button class="x" type="button" aria-label="Close" onclick={close}>×</button>
    </header>
    <div class="content">{@render children()}</div>
    {#if footer}<footer>{@render footer()}</footer>{/if}
  {/if}
</dialog>

<style>
  dialog {
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 64px);
    padding: 0;
    border: 1px solid var(--hair-strong);
    border-radius: var(--r-md);
    background: var(--card);
    color: var(--ink);
    box-shadow: var(--lift);
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: rgb(20 20 19 / 0.28);
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--s-3) var(--s-4);
    border-bottom: 1px solid var(--hair);
  }
  header h2 {
    font-family: var(--font-display);
    font-weight: 500;
    font-size: var(--t-xl);
  }
  .x {
    border: 0;
    background: transparent;
    font-size: 22px;
    line-height: 1;
    color: var(--graphite);
    cursor: pointer;
    padding: 2px 6px;
    border-radius: var(--r-sm);
  }
  .x:hover {
    background: var(--wash);
  }
  .content {
    padding: var(--s-4);
    overflow: auto;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-4);
    border-top: 1px solid var(--hair);
    background: var(--canvas);
  }
</style>
