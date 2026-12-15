<script lang="ts">
  import { onMount } from "svelte";
  import { getImportPreview, type ImportPreview } from "$lib/api";
  import { externalHttpUrl, plural } from "$lib/format";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import CallLimit from "../runs/CallLimit.svelte";
  import ModelReadiness from "./ModelReadiness.svelte";

  let { ws, siteUrl, sitemapUrl, initial, ready, busy, submit }: {
    ws: string; siteUrl: string; sitemapUrl: string; initial?: string[]; ready: boolean; busy: boolean; submit: (ids?: string[], sitemap?: string) => Promise<void>;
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
  const editorial = $derived(candidates.filter(p => p.category === "editorial"));
  const flagged = $derived(editorial.filter(p => p.jumpLinks?.length));
  const jumpCount = $derived(flagged.reduce((n, p) => n + (p.jumpLinks?.length ?? 0), 0));
  const examples = $derived(editorial.filter(p => !p.target).slice(0, 3));
  function articleLink(page: Page, fragment?: string) {
    const url = externalHttpUrl(page.url);
    if (!url) return null;
    const link = new URL(url);
    if (link.origin !== new URL(siteUrl).origin) return null;
    if (fragment) link.hash = fragment;
    return link.href;
  }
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
  {#if !ready}
    <p class="hint">Review the saved page text at any time. This scan used no model calls and can’t measure changes in traffic or search rankings.</p>
  {/if}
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
    {#if jumpCount}
      <section class="checks" aria-label="Section links to check">
        <h2>Check {plural(jumpCount, "section link")}</h2>
        <p>Readers may click and stay in place. Only the suggested destinations appear in the saved HTML. Try both versions on the live page before editing.</p>
        {#each flagged as page, i (page.id)}
          <details open={i === 0}>
            <summary>{page.title || page.path}</summary>
            {#each page.jumpLinks ?? [] as jump}
              <div class="jump">
                <strong>{jump.label}</strong>
                {#each [["Current", jump.current], ["Suggested", jump.suggested]] as [label, fragment]}
                  {@const url = articleLink(page, fragment)}
                  <div class="dest">
                    <span>{label}</span>
                    <code>{#if url}<ExternalLink href={url} title={label + " link for " + jump.label}>{fragment}</ExternalLink>{:else}{fragment}{/if}</code>
                  </div>
                {/each}
              </div>
            {/each}
          </details>
        {/each}
      </section>
    {/if}
    {#if data.target}
      <div class="target">
        <h2>Your page</h2>
        {#if target}
          {@const link = articleLink(target)}
          {#if link}<ExternalLink href={link}><strong>{target.title || target.path}</strong></ExternalLink>
          {:else}<strong>{target.title || target.path}</strong>{/if}
          <p class="hint">{target.path} · {labels[target.category]}</p>
          {#if target.excerpt}<blockquote>{target.excerpt}</blockquote>{/if}
        {:else}
          <p>{data.target} wasn’t imported. Check the crawl details or try another sitemap.</p>
        {/if}
      </div>
    {/if}
    {#if !ready && examples.length}
      <section class="articles" aria-label="Imported articles" data-testid="import-articles">
        <h2>Articles and guides</h2>
        {#each examples as page (page.id)}
          {@const link = articleLink(page)}
          <div class="article">
            <strong>{#if link}<ExternalLink href={link}>{page.title || page.path}</ExternalLink>{:else}{page.title || page.path}{/if}</strong>
            <span class="hint">{plural(page.wordCount, "word")}</span>
            <details>
              <summary>Read saved excerpt</summary>
              <blockquote>{page.excerpt.replace(/^# [^\n]*\n+/, "").trim() || page.excerpt}</blockquote>
            </details>
          </div>
        {/each}
        {#if editorial.length > examples.length + Number(target?.category === "editorial")}
          <p class="hint">Browse imported pages below for the full list.</p>
        {/if}
      </section>
    {/if}
  </div>
  {#if candidates.length === 0}
    <p class="notice">No editable pages in this scan. Check the sitemap and whether the site serves readable HTML. You can still build a profile for reference.</p>
  {:else if !ready}
    <p class="hint">{plural(editorial.length, "article or guide", "articles or guides")} can be ranked. Other editable pages need manual selection. Profile rules can protect additional content.</p>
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
  .checks { padding: var(--s-4); border-top: 1px solid var(--line); }
  .checks h2 { color: var(--review); }
  .checks p { color: var(--text-2); max-width: 65ch; }
  .checks summary { font-weight: 550; margin-top: var(--s-1); }
  .jump { border-top: 1px solid var(--line); padding: var(--s-3) 0; }
  .jump:last-child { padding-bottom: 0; }
  .jump strong { display: block; margin-bottom: var(--s-1); font-weight: 500; }
  .dest { display: grid; grid-template-columns: 6em minmax(0, 1fr); gap: var(--s-2); font-size: var(--t-meta); }
  .dest span { color: var(--text-2); line-height: 1.5; padding-top: var(--s-1); }
  .dest code { line-height: 1.5; font-size: inherit; }
  .dest :global(a) { display: inline-block; padding-block: var(--s-1); min-height: 28px; }
  @media (pointer: coarse) {
    .dest span { padding-top: var(--s-2); }
    .dest :global(a) { min-height: 44px; padding-block: var(--s-2); }
  }
  .articles { padding: var(--s-4) var(--s-4) var(--s-2); border-top: 1px solid var(--line); }
  .article { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 var(--s-3); align-items: baseline; padding-top: var(--s-2); }
  .article + .article { border-top: 1px solid var(--line); }
  .article strong { font-weight: 500; }
  .article details { grid-column: 1 / -1; }
  .article summary { font-size: var(--t-meta); color: var(--text-2); min-height: 36px; }
  .article blockquote { margin: 0 0 var(--s-3); white-space: pre-line; }
  @media (max-width: 480px) {
    .article strong { grid-column: 1 / -1; }
    .article details { grid-column: 2; }
    .article details[open] { grid-column: 1 / -1; }
  }
  @media (pointer: coarse) { .article summary { min-height: 44px; } }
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
