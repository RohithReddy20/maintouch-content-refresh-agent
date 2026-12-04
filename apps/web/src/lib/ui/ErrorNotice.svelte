<script lang="ts">
  import { ApiError, errorMessage } from "../api";
  import Button from "./Button.svelte";

  let { error, retry }: { error: unknown; retry?: () => void } = $props();
  const code = $derived(error instanceof ApiError ? error.code : null);
  const status = $derived(error instanceof ApiError ? error.status : null);
</script>

<div class="error" role="alert">
  <div>
    <p class="msg">{errorMessage(error)}</p>
    {#if code}
      <p class="xsmall muted"><span class="num">{status || "no response"}</span> <code>{code}</code></p>
    {/if}
  </div>
  {#if retry}<Button size="sm" onclick={retry}>Try again</Button>{/if}
</div>

<style>
  .error {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--s-3);
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--bad-line);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
  }
  .msg {
    color: var(--ink);
  }
</style>
