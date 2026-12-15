<script lang="ts">
  import { onMount } from "svelte";
  import { getImportPreview, type ImportPreview } from "$lib/api";
  import { plural } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import CallLimit from "../runs/CallLimit.svelte";
  import ModelReadiness from "./ModelReadiness.svelte";

  let { ws, sitemapUrl, initial, ready, busy, submit }: {
    ws: string; sitemapUrl: string; initial?: string[]; ready: boolean; busy: boolean; submit: (ids?: string[], sitemap?: string) => Promise<void>;
  } = $props();
  const report = resource(signal => getImportPreview(ws, signal));
  let disposed = false;
  const labels = { editorial: "Article or guide", manual: "Manual selection", locked: "Protected", empty: "No text", older: "Older import" };
  type Page = ImportPreview["items"][number];
  const editable = (p: Page) => p.category === "editorial" || p.category === "manual";
  const data = $derived(report.data);
  let chosen = $state<string[]>([]);
  const budget = $derived(data?.callLimit);
  const overLimit = $derived(budget?.limit != null && budget.used + chosen.length + 1 > budget.limit);
  const coverage = $derived(data?.coverage);
  const target = $derived(data?.items.find(p => p.target));
  const candidates = $derived(data?.items.filter(editable) ?? []);
  let blocked = $state(true);
  let libraryOpen = $state(false);
  let sitemap = $state("");
  let filter = $state("");
  const sources = $derived(data?.items.filter(p => chosen.includes(p.id)) ?? []);
  const matches = $derived(data?.items.filter(p => (p.path + " " + p.title).toLowerCase().includes(filter.trim().toLowerCase())) ?? []);

  function toggle(id: string) {
    chosen = chosen.includes(id) ? chosen.filter(i => i !== id) : [...chosen, id];
  }
  async function load() {
    const prior = report.data ? chosen : initial;
    await report.load();
    if (report.data) chosen = (prior ?? report.data.sources).filter(id => report.data!.items.some(p => p.id === id && p.canSource));
    libraryOpen = chosen.length === 0;
  }
  async function buildProfile() {
    await submit([...chosen]);
    if (!disposed && !ready) await report.load();
  }
  function draft(id = "pick") { router.go("inbox", null, { ws, draft: id }); }
  onMount(() => { void load(); return () => { disposed = true; report.abort(); }; });
</script>

{#if report.error}
  <ErrorNotice error={report.error} retry={load} />
{:else if !data}
  <Loading label="Reading imported pages" lines={3} />
{:else}
  {#if !ready}<p class="hint">Scanning pages uses no model calls. You can leave and return to this import.</p>{/if}
  <div class="sheet">
    <div class="summary">
      <div><strong>{coverage?.stored ?? data.items.length}</strong> Imported</div>
      <div><strong>{candidates.length}</strong> Editable</div>
      <div><strong>{data.items.filter(p => p.category === "locked").length}</strong> Protected</div>
    </div>
    {#if coverage}
      <div class="coverage">
        <p>{coverage.discovered} found · {coverage.failed} failed · {coverage.blocked} blocked · {coverage.omitted} over limit</p>
        {#if coverage.issues.length}
          <details>
            <summary>Inspect skipped pages ({coverage.issues.length} shown)</summary>
            {#each coverage.issues as issue}<p>{issue.url} — {issue.reason}</p>{/each}
          </details>
        {/if}
      </div>
    {/if}
    {#if data.target}
      <div class="target">
        <h2>Your page</h2>
        {#if target}
          <strong>{target.title || target.path}</strong>
          <p class="hint">{target.path} · {labels[target.category]}</p>
          {#if target.excerpt}<blockquote>{target.excerpt}</blockquote>{/if}
        {:else}
          <p>{data.target} wasn’t imported. Check the crawl details or try another sitemap.</p>
        {/if}
      </div>
    {/if}
  </div>
  {#if candidates.length === 0}
    <p class="notice">No editable pages in this scan. Check the sitemap and whether the site serves readable HTML. You can still build a profile for reference.</p>
  {:else if !ready}
    <p class="hint">{plural(candidates.filter(p => p.category === "editorial").length, "article or guide")} can be ranked. Other editable pages need manual selection. Profile rules can protect additional content.</p>
  {/if}
  {#if ready}
    <div class="actions">
      {#if target && editable(target)}<Button variant="primary" onclick={() => draft(target.id)}>Review this page</Button>{/if}
      {#if candidates.length}<Button variant={target && editable(target) ? "secondary" : "primary"} onclick={() => draft()}>Choose a page</Button>{/if}
      <Button onclick={() => router.go("brand", null, { ws })}>View brand profile</Button>
      <Button variant="ghost" onclick={() => router.go("inbox", null, { ws })}>Open inbox</Button>
    </div>
  {:else}
    <section class="sheet">
      <div class="sources">
        <h2>Sources for your brand profile</h2>
        <p class="hint">Choose up to eight pages that describe your business. Protected pages can supply facts without being edited.</p>
        {#each sources as p (p.id)}
          <label><input type="checkbox" checked={chosen.includes(p.id)} onchange={() => toggle(p.id)} disabled={busy} />{p.title || p.path} <span class="hint">{p.path}</span></label>
        {/each}
      </div>
      <details class="library" bind:open={libraryOpen}>
        <summary>Browse imported pages and change sources</summary>
        <input type="search" aria-label="Filter imported pages" placeholder="Find a title or path" bind:value={filter} />
        <div class="list">
          {#each matches as p (p.id)}
            <article>
              <label>
                <input type="checkbox" checked={chosen.includes(p.id)} onchange={() => toggle(p.id)} disabled={!p.canSource || busy || (!chosen.includes(p.id) && chosen.length >= 8)} />
                {p.title || p.path}
              </label>
              <p class="hint">{p.path} · {labels[p.category]} · {plural(p.wordCount, "word")}</p>
              {#if p.excerpt}<details><summary>Read excerpt</summary><blockquote>{p.excerpt}</blockquote></details>{/if}
            </article>
          {:else}
            <p>No matching pages.</p>
          {/each}
        </div>
      </details>
      <div class="confirm">
        <ModelReadiness bind:blocked />
        <p class="hint" aria-live="polite">{chosen.length ? `Sends text from ${plural(chosen.length, "page")} to this provider. Plan for ${chosen.length + 1} model calls including the profile. Retries can use more.` : "Select at least one readable source."}</p>
        {#if budget}
          <CallLimit {ws} reload={report.load} current={budget} />
          {#if overLimit && chosen.length}<p role="status">This selection needs at least {chosen.length + 1} requests. Adjust the limit or choose fewer sources.</p>{/if}
        {/if}
        <div class="actions">
          <Button variant="primary" {busy} disabled={report.loading || blocked || overLimit || !chosen.length || chosen.length > 8} onclick={buildProfile}>Build brand profile</Button>

        </div>
      </div>
    </section>
    <details>
      <summary>Scan again or change sitemap</summary>
      <form onsubmit={event => { event.preventDefault(); void submit(undefined, sitemap); }}>
        <label>Sitemap URL <span class="hint">Optional</span>
          <input type="url" inputmode="url" bind:value={sitemap} placeholder={sitemapUrl} autocomplete="off" spellcheck="false" />
        </label>
        <p class="hint">A new scan resets the source selection. Leave the URL blank to reuse the current sitemap.</p>
        <Button type="submit" {busy}>Scan again</Button>
      </form>
    </details>
  {/if}
{/if}

<style>
  .sheet { border: 1px solid var(--line-strong); border-top: 2px solid var(--ink); background: var(--surface); border-radius: var(--r-2); overflow-wrap: anywhere; }
  .summary, .sources, .target, .library, .confirm { padding: var(--s-4); }
  .summary { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: var(--s-2); font-size: var(--t-meta); }
  .summary strong { display: block; font-size: 1.75rem; font-weight: 550; font-variant-numeric: tabular-nums; }
  h2 { font-size: var(--t-read); margin-bottom: var(--s-2); }
  .coverage, .hint { color: var(--text-2); font-size: var(--t-meta); line-height: var(--lh-meta); }
  .target, .confirm, .library, article { border-top: 1px solid var(--line); }
  .coverage { padding: 0 var(--s-4) var(--s-3); }
  .notice { background: var(--review-tint); padding: var(--s-3); border-left: 2px solid var(--review); }
  blockquote { margin: var(--s-2) 0 0; border-left: 2px solid var(--signal); padding-left: var(--s-3); line-height: var(--lh-read); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--s-2); align-items: center; }
  label, summary { min-height: 44px; cursor: pointer; padding-block: var(--s-2); }
  label { display: block; }
  input[type="checkbox"] { width: 18px; height: 18px; vertical-align: middle; margin-right: var(--s-2); }
  form { display: grid; gap: var(--s-2); justify-items: start; }
  form label { width: 100%; }
  input[type="url"], input[type="search"] { width: 100%; min-height: 44px; }
  .list { max-height: min(45vh,360px); overflow: auto; margin-top: var(--s-3); }
  article { padding-bottom: var(--s-2); }
  .confirm { display: grid; gap: var(--s-3); }
  .actions :global(button) { min-height: 44px; }
</style>
