<script lang="ts">
  import { ApiError, errorMessage } from "../api";
  import Button from "./Button.svelte";

  let { error, retry }: { error: unknown; retry?: () => void } = $props();
  const code = $derived(error instanceof ApiError ? error.code : null);
  const status = $derived(error instanceof ApiError ? error.status : null);
</script>

<!-- What broke and what to do. Never apologises. -->
<div class="error" role="alert">
  <span class="mark" aria-hidden="true"></span>
  <div class="text">
    <p class="msg">{errorMessage(error)}</p>
    {#if code}
      <p class="meta muted"><span class="num">{status || "No response"}</span> · <code>{code}</code></p>
    {/if}
  </div>
  {#if retry}<Button size="sm" onclick={retry}>Try again</Button>{/if}
</div>

<style>
  .error {
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr) auto;
    align-items: start;
    gap: var(--s-3);
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--bad-line);
    background: var(--bad-tint);
    border-radius: var(--r-2);
  }
  .mark {
    width: 10px;
    height: 10px;
    margin-top: 5px;
    border-radius: var(--r-px);
    background: var(--bad-fill);
  }
  .text {
    min-width: 0;
    display: grid;
    gap: 2px;
  }
</style>
