<script lang="ts">
  import { ApiError, errorMessage, getPriorities, listPages, startCrawl, startRefresh } from "$lib/api";
  import { dateTime, humanize, pathOf, plural, relTime, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { avgRunCost, guardFeedback, parsePageTarget, parseUrlList, type GuardFeedback } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import type { CrawlStarted, RefreshStarted } from "./types";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const MAX_CRAWL_URLS = 50;
  const MAX_TOP = 5;

  const feedbackOf = (err: unknown): GuardFeedback =>
    err instanceof ApiError && !err.isNetwork ? guardFeedback(err) : { title: errorMessage(err), lines: [], hint: null };

  /* ---------------- crawl ---------------- */

  let crawlMode = $state<"sitemap" | "urls">("sitemap");
  let crawlText = $state("");
  const crawlUrls = $derived(parseUrlList(crawlText));
  let crawlBusy = $state(false);
  let crawlResult = $state<CrawlStarted | null>(null);
  let crawlError = $state<GuardFeedback | null>(null);
  const crawlJob = $derived(crawlResult?.jobId ? c.jobs[crawlResult.jobId] : undefined);
  const crawlInvalid = $derived(crawlMode === "urls" && (crawlUrls.length === 0 || crawlUrls.length > MAX_CRAWL_URLS));

  async function submitCrawl(e: SubmitEvent) {
    e.preventDefault();
    if (crawlInvalid || crawlBusy) return;
    crawlBusy = true;
    crawlError = null;
    crawlResult = null;
    try {
      crawlResult = await startCrawl(c.ws, crawlMode === "urls" ? { urls: crawlUrls } : {});
    } catch (err) {
      crawlError = feedbackOf(err);
    } finally {
      crawlBusy = false;
    }
  }

  /* ---------------- refresh ---------------- */

  let refreshMode = $state<"top" | "page">("top");
  let topN = $state<"1" | "2" | "3" | "4" | "5">("1");
  const topCount = $derived(Number(topN));
  let pageInput = $state("");
  let overrideCooldown = $state(false);
  let refreshBusy = $state(false);
  let refreshResult = $state<RefreshStarted | null>(null);
  let refreshError = $state<GuardFeedback | null>(null);

  const avg = $derived(avgRunCost(c.runCosts.data?.groups));
  const runsToStart = $derived(refreshMode === "top" ? topCount : 1);

  // Dry run: which pages the prioritizer would pick right now (read-only, spends nothing).
  const preview = resource((signal) => getPriorities(c.ws, { limit: topCount }, signal));
  $effect(() => {
    if (refreshMode === "top") void preview.load();
  });

  // A typed URL or path resolves to a crawled page, with the guard-relevant flags shown before anything starts.
  const target = $derived(parsePageTarget(pageInput));
  const resolved = resource(async (signal) => {
    const t = target;
    if (!t || t.kind !== "path") return null;
    const res = await listPages(c.ws, { q: t.path, limit: 25 }, signal);
    return { path: t.path, page: res.items.find((p) => p.path === t.path) ?? null };
  });
  $effect(() => {
    const t = target;
    if (refreshMode !== "page" || !t || t.kind !== "path") return;
    const timer = setTimeout(() => void resolved.load(), 300);
    return () => clearTimeout(timer);
  });
  const match = $derived(target?.kind === "path" && resolved.data?.path === target.path ? resolved.data : null);

  async function submitRefresh(e: SubmitEvent) {
    e.preventDefault();
    if (refreshBusy) return;
    refreshError = null;
    refreshResult = null;
    let body: Parameters<typeof startRefresh>[1];
    if (refreshMode === "top") {
      body = { limit: topCount };
    } else {
      const t = target;
      if (!t) {
        refreshError = { title: "Enter a page id, URL or path", lines: [], hint: null };
        return;
      }
      let pageId: string;
      if (t.kind === "id") {
        pageId = t.id;
      } else {
        refreshBusy = true;
        const found = match ?? (await resolved.load().then(() => (resolved.data?.path === t.path ? resolved.data : null)));
        refreshBusy = false;
        if (!found?.page) {
          refreshError = {
            title: `No crawled page at ${t.path}`,
            lines: [],
            hint: "Crawl it with specific URLs first, then start the refresh.",
          };
          return;
        }
        pageId = found.page.id;
      }
      body = overrideCooldown ? { pageId, overrideCooldown: true } : { pageId };
    }
    refreshBusy = true;
    try {
      const res = await startRefresh(c.ws, body);
      refreshResult = res;
      const first = res.started[0];
      if (first) c.selectRun(first.runId);
      void c.runs.load();
    } catch (err) {
      refreshError = feedbackOf(err);
    } finally {
      refreshBusy = false;
    }
  }

  const jobBadge = (jobId: string | null) => {
    const j = jobId ? c.jobs[jobId] : undefined;
    return j ? { tone: j.status === "failed" ? ("bad" as const) : j.status === "completed" ? ("ok" as const) : ("info" as const), label: humanize(j.status), error: j.error } : null;
  };
</script>

{#snippet feedback(f: GuardFeedback)}
  <div class="refusal" role="alert">
    <p class="small"><strong>{f.title}</strong></p>
    {#if f.lines.length}
      <ul class="small">
        {#each f.lines as line, i (i)}<li>{line}</li>{/each}
      </ul>
    {/if}
    {#if f.hint}<p class="xsmall muted">{f.hint}</p>{/if}
  </div>
{/snippet}

{#snippet job(jobId: string | null)}
  {@const b = jobBadge(jobId)}
  <span class="job">
    Job <code class="num">{jobId ?? "not queued (duplicate)"}</code>
    {#if b}<Badge tone={b.tone}>{b.label}</Badge>{:else if jobId}<Badge tone="neutral">Queued</Badge>{/if}
  </span>
  {#if b?.error}<p class="xsmall err">{b.error}</p>{/if}
{/snippet}

<Panel title="Manual triggers" subtitle="Start a crawl or a refresh outside the weekly schedule.">
  <div class="sections">
    <form class="trigger" onsubmit={submitCrawl} aria-labelledby="{uid}-crawl">
      <div class="row">
        <h3 id="{uid}-crawl">Crawl</h3>
        <Segmented
          label="Crawl scope"
          options={[
            { value: "sitemap", label: "Full sitemap" },
            { value: "urls", label: "Specific URLs" },
          ]}
          bind:value={crawlMode}
        />
      </div>
      {#if crawlMode === "urls"}
        <label class="field">
          <span class="small">URLs or paths on this site, one per line</span>
          <textarea rows="3" bind:value={crawlText} placeholder="/pricing&#10;https://example.com/blogs/a-post" spellcheck="false"></textarea>
          <span class="xsmall" class:muted={crawlUrls.length <= MAX_CRAWL_URLS} class:over={crawlUrls.length > MAX_CRAWL_URLS}>
            {plural(crawlUrls.length, "URL")}{crawlUrls.length > MAX_CRAWL_URLS ? `, the limit is ${MAX_CRAWL_URLS}` : ""}
          </span>
        </label>
      {:else}
        <p class="small muted">
          A polite, robots-aware crawl of the whole sitemap.
          {#if c.health.data?.crawl.lastCrawlAt}Last crawl {relTime(c.health.data.crawl.lastCrawlAt)}.{/if}
        </p>
      {/if}
      <div class="row end">
        <span class="xsmall muted">Crawling spends no LLM budget.</span>
        <Button type="submit" variant="secondary" busy={crawlBusy} disabled={crawlInvalid} data-testid="crawl-start">
          {crawlMode === "urls" ? `Crawl ${plural(crawlUrls.length, "URL")}` : "Start crawl"}
        </Button>
      </div>
      {#if crawlError}{@render feedback(crawlError)}{/if}
      {#if crawlResult}
        <div class="result" role="status">
          <p class="small">
            <strong>Crawl queued</strong>
            ({crawlResult.scope === "urls" ? plural(crawlResult.urls?.length ?? 0, "URL") : "full sitemap"}).
          </p>
          {@render job(crawlResult.jobId)}
          {#if c.lastCrawl && crawlJob}
            <p class="xsmall muted">
              Crawl {c.lastCrawl.status}{c.lastCrawl.pages !== undefined ? `, ${plural(c.lastCrawl.pages, "page")}` : ""}
              {relTime(c.lastCrawl.at)}{c.lastCrawl.error ? `: ${c.lastCrawl.error}` : ""}
            </p>
          {/if}
        </div>
      {/if}
    </form>

    <form class="trigger" onsubmit={submitRefresh} aria-labelledby="{uid}-refresh">
      <div class="row">
        <h3 id="{uid}-refresh">Refresh</h3>
        <Segmented
          label="Refresh target"
          options={[
            { value: "top", label: "Top prioritized" },
            { value: "page", label: "Specific page" },
          ]}
          bind:value={refreshMode}
        />
      </div>

      {#if refreshMode === "top"}
        <div class="row">
          <span class="small" id="{uid}-n">Pages to refresh</span>
          <Segmented label="Pages to refresh" options={Array.from({ length: MAX_TOP }, (_, i) => ({ value: String(i + 1) as typeof topN, label: String(i + 1) }))} bind:value={topN} />
        </div>
        <div class="preview" aria-live="polite">
          {#if preview.error && !preview.data}
            <p class="xsmall muted">Couldn't load the prioritizer's picks: {errorMessage(preview.error)}</p>
          {:else if preview.data}
            {#if preview.data.selected.length}
              <p class="xsmall muted">The prioritizer would pick, right now:</p>
              <ol>
                {#each preview.data.selected as s (s.pageId)}
                  <li class="small"><code>{pathOf(s.url)}</code> <span class="num faint">score {s.score.toFixed(3)}</span></li>
                {/each}
              </ol>
              {#if preview.data.selected.length < topCount}
                <p class="xsmall muted">Only {plural(preview.data.selected.length, "page")} is eligible; the rest are locked, in cooldown or running.</p>
              {/if}
            {:else}
              <p class="xsmall muted">No eligible page right now: every candidate is locked, in cooldown or already running.</p>
            {/if}
            <p class="xsmall faint">GSC source: {preview.data.gscModeLabel}</p>
          {:else}
            <p class="xsmall faint">Asking the prioritizer…</p>
          {/if}
        </div>
      {:else}
        <label class="field">
          <span class="small">Page id, URL or path</span>
          <input type="text" bind:value={pageInput} placeholder="/blogs/a-post" spellcheck="false" autocomplete="off" />
        </label>
        {#if target?.kind === "path"}
          <div class="preflight" aria-live="polite">
            {#if match}
              {#if match.page}
                {@const p = match.page}
                <p class="small"><code>{p.path}</code> <span class="muted">{p.title ?? ""}</span></p>
                <div class="flags">
                  {#if p.locked}<Badge tone="bad" title={p.lockReason ?? undefined}>Locked: the guard will refuse it</Badge>{/if}
                  {#if p.inCooldown}<Badge tone="warn">In cooldown until {dateTime(p.cooldownEndsAt)}</Badge>{/if}
                  {#if p.activeRun}<Badge tone="warn">Active run ({humanize(p.activeRun.state).toLowerCase()})</Badge>{/if}
                  {#if !p.locked && !p.inCooldown && !p.activeRun}<Badge tone="ok">Eligible</Badge>{/if}
                </div>
              {:else}
                <p class="small muted">No crawled page at <code>{match.path}</code>. Crawl it first.</p>
              {/if}
            {:else if resolved.error}
              <p class="xsmall muted">Couldn't look the page up: {errorMessage(resolved.error)}</p>
            {/if}
          </div>
        {:else if target?.kind === "id"}
          <p class="xsmall muted">Page id. The guard checks locks, cooldown and active runs when you start.</p>
        {/if}
        <label class="check small">
          <input type="checkbox" bind:checked={overrideCooldown} />
          Override the publish cooldown for this page
        </label>
      {/if}

      <div class="budget" role="note">
        <p class="small">
          <strong>This spends real LLM budget.</strong>
          Drafting, claim verification and the judge run on every page:
          {#if avg}
            about <span class="num">{usd(avg.avgUsd)}</span> per page, the average of {plural(avg.runs, "refresh run")} in the cost ledger.
          {:else}
            a few dollars per page.
          {/if}
        </p>
        {#if avg && runsToStart > 1}
          <p class="xsmall muted">{runsToStart} pages: about <span class="num">{usd(avg.avgUsd * runsToStart)}</span>.</p>
        {/if}
      </div>

      <div class="row end">
        <span class="xsmall muted">Runs stop at human approval. Nothing publishes on its own.</span>
        <Button type="submit" variant="primary" busy={refreshBusy} disabled={refreshMode === "page" && !target} data-testid="refresh-start">
          {runsToStart > 1 ? `Start ${runsToStart} refreshes` : "Start refresh"}
        </Button>
      </div>

      {#if refreshError}{@render feedback(refreshError)}{/if}
      {#if refreshResult}
        <div class="result" role="status">
          <p class="small"><strong>{plural(refreshResult.started.length, "run")} started</strong>. The timeline follows the first one.</p>
          <ul class="started">
            {#each refreshResult.started as s (s.runId)}
              <li>
                <code>{pathOf(s.url)}</code>
                <button type="button" class="linkish small" onclick={() => c.selectRun(s.runId)}>Run <span class="num">{s.runId.slice(0, 8)}</span></button>
                {@render job(s.jobId)}
              </li>
            {/each}
          </ul>
          {#if refreshResult.skipped.length}
            <p class="xsmall"><strong>Skipped</strong></p>
            <ul class="xsmall">
              {#each refreshResult.skipped as s (s.pageId)}<li><code>{pathOf(s.url)}</code>: {s.reasons.join("; ")}</li>{/each}
            </ul>
          {/if}
          {#if refreshResult.warnings.length}
            <ul class="xsmall warn-list">
              {#each refreshResult.warnings as w, i (i)}<li>{w}</li>{/each}
            </ul>
          {/if}
        </div>
      {/if}
    </form>
  </div>
</Panel>

<style>
  .sections {
    display: grid;
  }
  .trigger {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) 0;
    border-top: 1px solid var(--hair);
  }
  .trigger:first-child {
    padding-top: 0;
    border-top: 0;
  }
  .trigger:last-child {
    padding-bottom: 0;
  }
  h3 {
    font-size: var(--t-md);
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  .row.end {
    justify-content: space-between;
  }
  .field {
    display: grid;
    gap: var(--s-1);
  }
  .field textarea,
  .field input {
    width: 100%;
    font-family: var(--font-mono);
    font-size: var(--t-sm);
  }
  .over {
    color: var(--bad);
  }
  .check {
    display: flex;
    gap: var(--s-2);
    align-items: center;
  }
  .preview ol {
    margin: var(--s-1) 0;
    padding-left: var(--s-5);
    display: grid;
    gap: 2px;
  }
  .preflight {
    display: grid;
    gap: var(--s-1);
  }
  .flags {
    display: flex;
    gap: var(--s-1);
    flex-wrap: wrap;
  }
  .budget {
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--warn-line);
    border-left: 3px solid var(--warn);
    background: var(--warn-tint);
    border-radius: var(--r-sm);
    display: grid;
    gap: 2px;
  }
  .refusal {
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--bad-line);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
    display: grid;
    gap: var(--s-1);
  }
  .refusal ul,
  .result ul {
    margin: 0;
    padding-left: var(--s-5);
  }
  .result {
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--ok-line);
    border-left: 3px solid var(--ok);
    background: var(--card);
    border-radius: var(--r-sm);
    display: grid;
    gap: var(--s-1);
  }
  .result .started {
    list-style: none;
    padding: 0;
    display: grid;
    gap: var(--s-1);
  }
  .started li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    align-items: center;
  }
  .job {
    display: inline-flex;
    gap: var(--s-2);
    align-items: center;
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .err {
    color: var(--bad);
    font-family: var(--font-mono);
  }
  .warn-list {
    color: var(--warn);
  }
  .linkish {
    border: 0;
    background: none;
    padding: 0;
    color: var(--act);
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
    cursor: pointer;
  }
</style>
