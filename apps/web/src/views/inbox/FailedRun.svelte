<script lang="ts">
  import type { RunDetail } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import { failureGuidance } from "./logic";

  let { detail, readOnly, stale }: { detail: RunDetail; readOnly: boolean; stale: boolean } = $props();
  const page = $derived(detail.page);
  const guidance = $derived(failureGuidance(detail));
  const error = $derived(detail.run.error || detail.steps.at(-1)?.error);
  const limit = $derived(/daily (?:model )?(?:request|call) limit|daily_call_limit/i.test(error ?? ""));
</script>

<section class="failure" aria-label="Failed refresh" data-state="failed" data-testid="run-state">
  <h3>{guidance.title}</h3>
  {#if guidance.delivery}
    <p>Check the destination and delivery records before trying again. The change may have reached the destination even if the app lost the response.</p>
  {:else if guidance.beforeReview}
    {#if limit}
      <p>The site reached its daily model request limit. Check the remaining requests before starting again.</p>
    {:else if page.latestFetchFailure}
      <p>The last page scan failed. Check the URL and scan it again before requesting a draft.</p>
    {:else}
      <p>Check the saved error and resolve the cause first. A new assessment starts from the current saved page and can use more model requests.</p>
    {/if}
  {:else}
    <p>The saved steps don’t confirm where the run stopped. Check the last attempt and any delivery records before starting again.</p>
  {/if}
  {#if error}
    <details>
      <summary>Saved error</summary>
      <p class="error-text">{error}</p>
    </details>
  {/if}
  {#if readOnly}
    <p>Open Run details below for the saved steps of this archived website.</p>
  {:else}
    <div class="actions">
      <a href={router.href("runs", null, { run: detail.run.id })}>View run timeline</a>
      {#if guidance.delivery}
        <a href={router.href("runs", null, { section: "publications" })}>Inspect deliveries</a>
      {:else if guidance.beforeReview && limit}
        <a href={router.href("runs", null, { section: "costs" })}>Check site limit</a>
      {/if}
    </div>
    {#if guidance.beforeReview && !stale}
      {#if page.activeRunId}
        <a href={router.href("inbox", page.activeRunId, { filter: "all" })}>Open the current refresh for this page</a>
      {:else if page.latestFetchFailure}
        <a href={router.href("runs", null, { section: "manual", scan: page.path })}>Set up a rescan of this page</a>
      {:else if page.locked}
        <p>This page is locked. Check its protection under Brand &amp; rules.</p>
      {:else if page.activeRunId === null}
        <div><Button size="sm" aria-haspopup="dialog" onclick={() => router.setQuery({ draft: page.id })}>Set up a new refresh…</Button></div>
      {/if}
    {/if}
  {/if}
</section>

<style>
  .failure {
    display: grid; gap: var(--s-2); padding: var(--s-4); border-inline-start: 3px solid var(--bad);
    background: var(--surface); overflow-wrap: anywhere; font-size: var(--t-ui); line-height: 1.55;
  }
  h3 { font-size: var(--t-read); }
  p { max-width: var(--measure); color: var(--text-2); }
  summary { cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .error-text { white-space: pre-wrap; margin-top: var(--s-2); font-family: var(--font-mono); font-size: var(--t-meta); }
  .actions { display: flex; gap: 0 var(--s-4); flex-wrap: wrap; }
  a, summary { padding-block: var(--s-1); min-height: 32px; }
  @media (pointer: coarse) { a, summary { padding-block: var(--s-3); min-height: 44px; } }
</style>
