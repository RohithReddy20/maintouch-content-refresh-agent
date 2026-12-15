<script lang="ts">
  import { onMount } from "svelte";
  import { getOnboarding, startOnboarding, type WorkspaceDetail, type WorkspaceOnboarding } from "$lib/api";
  import { plural } from "$lib/format";
  import ImportReview from "./ImportReview.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { router } from "$lib/router.svelte";
  import { workspace } from "$lib/workspace.svelte";

  let { site }: { site: WorkspaceDetail } = $props();
  const uid = $props.id();
  let progress = $state<WorkspaceOnboarding | null>(null);
  let error = $state<unknown>(null);
  let busy = $state(false);
  let sitemap = $state("");
  let timer: ReturnType<typeof setTimeout>;
  let disposed = false;
  const controller = new AbortController();

  const words: Record<WorkspaceOnboarding["status"], string> = {
    pending: "Ready to start setup",
    preview: "Review your import",
    queued: "Waiting for the worker",
    crawling: "Crawling the website",
    extracting_brand: "Building the brand profile",
    failed: "Setup needs attention",
    ready: "Your workspace is ready",
  };

  function update(result: WorkspaceOnboarding) {
    if (disposed) return;
    if (["preview", "extracting_brand", "ready"].includes(result.status) && !router.query.setup) {
      router.setQuery({ setup: "progress" });
    }
    progress = result;
    error = null;
    if (["queued", "crawling", "extracting_brand"].includes(result.status)) timer = setTimeout(check, 2000);
    if (result.status === "ready" || (result.status === "preview" && site.pages.total !== result.pageCount)) void workspace.load();
  }

  async function check() {
    clearTimeout(timer);
    try {
      update(await getOnboarding(site.id, controller.signal));
    } catch (err) {
      if (!disposed) error = err;
    }
  }

  async function submit(sourceIds?: string[], sitemapOverride = sitemap) {
    if (busy) return;
    clearTimeout(timer);
    busy = true;
    error = null;
    try {
      update(await startOnboarding(site.id, sourceIds ? { sourceIds } : { sitemapUrl: sitemapOverride.trim() || undefined }));
    } catch (err) {
      if (!disposed) error = err;
    } finally {
      if (!disposed) busy = false;
    }
  }

  onMount(() => {
    void check();
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
    };
  });

  const crawled = $derived(!!progress && (progress.status === "ready" || progress.status === "extracting_brand" || (progress.status === "failed" && progress.pageCount > 0)));
</script>

<section class="setup" aria-labelledby="{uid}-h" data-testid="onboarding-status">
  <header>
    <p class="site">{site.siteUrl}</p>
    <h1 id="{uid}-h" class="display" aria-live="polite">{progress ? words[progress.status] : "Website setup"}</h1>
  </header>
  {#if !progress && !error}
    <Loading label="Checking setup progress" lines={2} />
  {:else if progress}
    {#if progress.error}<p class="failure" role="alert">{progress.error}</p>{/if}
    {#if progress.status === "preview" || progress.status === "ready" || (progress.status === "failed" && progress.sourceIds)}
      <ImportReview ws={site.id} siteUrl={site.siteUrl} sitemapUrl={site.sitemapUrl ?? new URL("/sitemap.xml", site.siteUrl).href} ready={progress.status === "ready"} initial={progress.sourceIds} {busy} {submit} />
    {:else}
    <div class="steps">
      <div class="step">
        <i class="done" aria-hidden="true"></i>
        <div><h2>Workspace created</h2><p>{site.name}</p></div>
      </div>
      <div class="step">
        <i class:done={crawled} class:active={progress.status === "crawling"} aria-hidden="true"></i>
        <div><h2>Website crawl</h2><p>{crawled || progress.pageCount > 0 ? `${plural(progress.pageCount, "page")} found` : progress.status === "crawling" ? "Reading public pages" : "Waiting for the crawler"}</p></div>
      </div>
      <div class="step">
        <i class:active={progress.status === "extracting_brand"} aria-hidden="true"></i>
        <div><h2>Brand profile</h2><p>{progress.status === "extracting_brand" ? "Extracting brand voice and facts" : "Starts after you choose your sources"}</p></div>
      </div>
    </div>
    {#if progress.status === "failed" || progress.status === "pending"}
      <form onsubmit={(event) => { event.preventDefault(); void submit(); }} class="retry">
        {#if progress.status === "failed"}
          <label for="{uid}-sitemap">Use another sitemap <span class="muted meta">Optional</span></label>
          <input id="{uid}-sitemap" type="url" inputmode="url" bind:value={sitemap} autocomplete="off" spellcheck="false"
            placeholder={site.sitemapUrl ?? new URL("/sitemap.xml", site.siteUrl).href} />
        {/if}
        <div class="actions"><Button type="submit" variant="primary" {busy}>{progress.status === "failed" ? "Retry setup" : "Start setup"}</Button></div>
      </form>
    {:else}
      <p class="next">Setup runs in the background. You can return to this workspace to check its progress.</p>
    {/if}
    {/if}
  {/if}
  {#if error}<ErrorNotice {error} retry={check} />{/if}
</section>

<style>
  .setup { grid-template-columns: minmax(0,1fr); width: min(100%, 784px); padding: clamp(32px, 8vh, 80px) clamp(16px, 4vw, 48px); margin: 0 auto; display: grid; gap: var(--s-5); align-content: start; }
  header { display: grid; gap: var(--s-2); }
  .site, .step p { color: var(--text-2); overflow-wrap: anywhere; }
  .steps { background: var(--surface); border: 1px solid var(--line-strong); border-top: 2px solid var(--ink); border-radius: var(--r-2); padding: 0 var(--s-5); }
  .step { display: flex; align-items: baseline; gap: var(--s-3); padding: var(--s-4) 0; }
  .step + .step { border-top: 1px solid var(--line); }
  .step i { width: 9px; height: 9px; flex-shrink: 0; border: 1px solid var(--line-input); }
  .step i.done { background: var(--ok-fill); border-color: var(--ok-fill); }
  .step i.active { border: 2px solid var(--ink); }
  .step h2 { font-size: var(--t-ui); }
  .step p { margin-top: 3px; font-size: var(--t-meta); }
  .next { color: var(--text-2); max-width: 60ch; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
  .actions :global(button) { min-height: 40px; }
  .retry { display: grid; gap: var(--s-2); }
  .retry input { width: 100%; max-width: 420px; min-height: 40px; }
  .retry label { font-weight: 500; }
  .retry label span { margin-left: var(--s-1); }
  .retry .actions { margin-top: var(--s-2); }
  .failure { border-left: 2px solid var(--bad-fill); padding: var(--s-3); background: var(--bad-tint); overflow-wrap: anywhere; }
</style>
