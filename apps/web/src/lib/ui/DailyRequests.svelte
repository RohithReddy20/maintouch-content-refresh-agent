<script lang="ts">
  import { int, plural } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import type { dailyRequests } from "$lib/daily-requests.svelte";

  let { usage, minimum = 1, expected = minimum, refresh = false, retry = 0 }: {
    usage: ReturnType<typeof dailyRequests>;
    minimum?: number;
    expected?: number;
    refresh?: boolean;
    retry?: number;
  } = $props();
  const count = $derived(usage.current);
  const left = $derived(usage.remaining);
</script>

<div class="allowance" data-testid="daily-requests" aria-live="polite">
  {#if usage.error}
    <p class="warn">Daily usage unavailable. The server will check this website’s limit when you start.</p>
  {:else if count}
    <p>
      <strong>{#if left === null}{int(count.used)} used · No site limit{:else if count.limit === 0}Model requests paused{:else}{int(left)} of {int(count.limit!)} requests left{/if}</strong>
      {count.limit === 0 ? " · Change the limit to resume" : " · This website · Resets at 00:00 UTC"}
    </p>
    {#if left !== null && left < minimum && count.limit !== 0}
      <p class="warn">{minimum > 1 ? `A new check needs at least ${plural(minimum, "request")}.` : "This website has reached its daily limit."}</p>
    {:else if left !== null && left > 0 && left < expected}
      <p class="warn">There may be too few requests to finish. Work can stop partway through.</p>
    {/if}
    {#if retry > 0 && left !== null && left > 0 && left < retry}
      <p class="warn">Retrying all missing answers may take more than the remaining requests.</p>
    {/if}
    {#if refresh && left !== null && left >= 1}
      <p>Each draft needs a request. Verifying edits, scoring and retries use more.</p>
    {/if}
  {:else}
    <p>Checking daily model requests…</p>
  {/if}
  <div class="tools">
    <a href={router.href("runs", null, { section: "costs" })}>Manage site limit</a>
    <button type="button" disabled={!count && !usage.error} onclick={usage.reload}>Recheck usage</button>
  </div>
</div>

<style>
  .allowance { min-width: 0; padding-block: var(--s-2); border-block: 1px solid var(--line); color: var(--text-2); font-size: var(--t-meta); line-height: 1.55; }
  strong { color: var(--ink); font-weight: 600; font-variant-numeric: tabular-nums; }
  .tools { display: flex; gap: 0 var(--s-4); align-items: center; flex-wrap: wrap; }
  a, button { display: inline-flex; align-items: center; min-height: 30px; color: var(--ink); text-decoration: underline; text-underline-offset: 3px; background: none; border: 0; padding: 0; }
  .warn { color: var(--review); font-weight: 550; }
  @media (pointer: coarse) { a, button { min-height: 44px; } }
</style>
