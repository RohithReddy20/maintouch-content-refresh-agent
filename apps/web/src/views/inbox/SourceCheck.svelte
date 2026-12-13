<script lang="ts">
  import { checkRunSource } from "$lib/api";
  import { dateTime, shortSha } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";

  let { runId, repo, configured }: { runId: string; repo: string; configured: boolean } = $props();
  const comparison = resource(signal => checkRunSource(runId, signal));
  const result = $derived(comparison.data);
</script>

<section aria-label="Repository comparison" data-testid="source-check">
  <div class="row">
    <span>GitHub · <strong>{repo}</strong></span>
    {#if configured}
      <Button size="sm" onclick={comparison.load} busy={comparison.loading}>
        {result || comparison.error ? "Check again" : "Compare source file"}
      </Button>
    {/if}
  </div>
  <div role="status">
    {#if !configured}
      Set GITHUB_TOKEN on the server to check this file before approval.
    {:else if comparison.loading}
      Reading the Markdown file on GitHub…
    {:else if comparison.error}
      The file couldn’t be checked. Check the repository, branch and server access.
    {:else if result}
      {#if result.status === "matched"}
        <strong>Markdown matches.</strong> Preview will check again. This comparison excludes front matter and the public website.
      {:else if result.status === "different"}
        <strong class="warn">Different Markdown.</strong> Check the file path, formatting and page revision. GitHub delivery is blocked until the content matches.
      {:else}
        <strong class="warn">File missing.</strong> Check the branch and content directory. Delivery requires an existing Markdown file.
      {/if}
      <p class="meta">{result.filePath} · {result.branch} · {shortSha(result.baseSha)} · {dateTime(result.checkedAt)}</p>
    {:else}
      Source not checked. Compare the saved page with the repository before approval. This reads one file and makes no changes.
    {/if}
  </div>
  {#if !configured || comparison.error || (result && result.status !== "matched")}
    <a href={router.href(router.view, router.id, { ...router.query, settings: "publishing" })}>Check publishing settings</a>
  {/if}
</section>

<style>
  section {
    padding: var(--s-3);
    border-block: 1px solid var(--line);
    color: var(--text-2);
    display: grid;
    gap: var(--s-2);
    overflow-wrap: anywhere;
    font-size: var(--t-meta);
  }
  .row { display: flex; flex-wrap: wrap; gap: var(--s-2); justify-content: space-between; align-items: center; }
  strong { color: var(--ink); }
  .warn { color: var(--bad); }
  .meta { margin-top: var(--s-2); font-family: var(--font-mono); }
</style>
