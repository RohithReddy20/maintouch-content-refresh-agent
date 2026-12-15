<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { ApiError, errorMessage, getPriorities, listPages, startCrawl, startRefresh } from "$lib/api";
  import { dateTime, humanize, pathOf, plural, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { router } from "$lib/router.svelte";
  import { dailyRequests } from "$lib/daily-requests.svelte";
  import DailyRequests from "$lib/ui/DailyRequests.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { avgRunCost, guardFeedback, parsePageTarget, parseUrlList, triggerMove, usd2, type GuardFeedback, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";
  import type { CrawlStarted, RefreshStarted } from "./types";

  import { availability } from "$lib/workflow";
  let { c }: { c: RunsConsole } = $props();
  const { queueOffline, modelUnavailable } = $derived(availability(c.apiHealth.data));
  const uid = $props.id();

  const MAX_CRAWL_URLS = 50;
  const MAX_TOP = 5;

  const feedbackOf = (err: unknown): GuardFeedback =>
    err instanceof ApiError && !err.isNetwork ? guardFeedback(err) : { title: errorMessage(err), lines: [], hint: null };

  /* ---------------- whose move ---------------- */

  const awaiting = $derived(c.runList.filter((r) => r.state === "awaiting_approval").length);
  const executing = $derived(c.locks.filter((r) => r.state !== "awaiting_approval").length);
  const coverage = $derived(workspace.current?.crawlCoverage);
  const crawlStale = $derived(c.health.data ? c.health.data.crawl.stale : false);
  /** The one orange button on this panel, if any (DESIGN_PLAN §2: orange means your move). */
  const move = $derived(c.health.data && c.runs.data ? triggerMove({ crawlStale, awaiting, executing }) : null);

  /* ---------------- crawl ---------------- */

  const scanPath = untrack(() => router.query.scan?.startsWith("/") && !router.query.scan.startsWith("//") &&
    !/[\r\n]/.test(router.query.scan) ? router.query.scan : "");
  let crawlMode = $state<"sitemap" | "urls">(scanPath ? "urls" : "sitemap");
  let crawlText = $state(scanPath);
  const crawlUrls = $derived(parseUrlList(crawlText));
  let crawlBusy = $state(false);
  let crawlResult = $state<CrawlStarted | null>(null);
  let crawlError = $state<GuardFeedback | null>(null);
  const crawlJob = $derived(crawlResult?.jobId ? c.jobs[crawlResult.jobId] : undefined);
  const crawlInvalid = $derived(crawlMode === "urls" && (crawlUrls.length === 0 || crawlUrls.length > MAX_CRAWL_URLS));
  const lastCrawlAt = $derived(c.health.data?.crawl.lastCrawlAt ?? null);

  async function submitCrawl(e: SubmitEvent) {
    e.preventDefault();
    if (queueOffline || crawlInvalid || crawlBusy) return;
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

  let refreshMode = $state<"top" | "page">(untrack(() => router.query.target === "page" ? "page" : "top"));
  let topN = $state<"1" | "2" | "3" | "4" | "5">("1");
  const topCount = $derived(Number(topN));
  let pageInput = $state("");
  let overrideCooldown = $state(false);
  let refreshBusy = $state(false);
  let refreshResult = $state<RefreshStarted | null>(null);
  let refreshError = $state<GuardFeedback | null>(null);

  const avg = $derived(avgRunCost(c.runCosts.data?.groups));
  const runsToStart = $derived(refreshMode === "top" ? topCount : 1);
  const usage = dailyRequests(() => c.ws, () => !refreshBusy && (!!router.query.action || (!router.query.run && router.query.section === "manual")));

  // Dry run: which pages the prioritizer would pick right now (read-only, spends nothing).
  const preview = resource((signal) => getPriorities(c.ws, { limit: topCount }, signal));
  $effect(() => {
    if (refreshMode === "top") void preview.load();
  });

  // A typed URL or path resolves to a crawled page, with the guard-relevant flags shown before anything starts.
  const target = $derived(parsePageTarget(pageInput, workspace.current?.siteUrl));
  const resolved = resource(async (signal) => {
    const t = target;
    const path = t?.kind === "path" ? t.path : "";
    const res = await listPages(c.ws, { q: path || undefined, limit: 25 }, signal);
    return { path, page: res.items.find((p) => p.path === path) ?? null, options: res.items };
  });
  $effect(() => {
    const t = target;
    if (refreshMode !== "page" || t?.kind === "id") return;
    const timer = setTimeout(() => void resolved.load(), 300);
    return () => clearTimeout(timer);
  });
  const match = $derived(target?.kind === "path" && resolved.data?.path === target.path ? resolved.data : null);
  const blockedPage = $derived(match && (!match.page || match.page.locked || match.page.activeRun || (match.page.inCooldown && !overrideCooldown)));
  const unavailableTarget = $derived(refreshMode === "top" ? preview.data?.selected.length === 0 : !target || !!blockedPage);
  let disposed = false;
  onDestroy(() => { disposed = true; resolved.abort(); preview.abort(); });

  async function submitRefresh(e: SubmitEvent) {
    e.preventDefault();
    if (queueOffline || modelUnavailable || refreshBusy || unavailableTarget || usage.blocked()) return;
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
        if (disposed) return;
        if (!found?.page) {
          if (resolved.error) { refreshError = feedbackOf(resolved.error); return; }
          refreshError = {
            title: `No crawled page at ${t.path}`,
            lines: [],
            hint: "Crawl it with specific URLs first, then start the refresh.",
          };
          return;
        }
        if (found.page.locked || found.page.activeRun || (found.page.inCooldown && !overrideCooldown)) return;
        pageId = found.page.id;
      }
      body = overrideCooldown ? { pageId, overrideCooldown: true } : { pageId };
    }
    refreshBusy = true;
    try {
      const res = await startRefresh(c.ws, body);
      if (disposed) return;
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

  const jobState = (jobId: string | null): { tone: Tone; word: string; error?: string } | null => {
    if (!jobId) return null;
    const j = c.jobs[jobId];
    if (!j) return { tone: "idle", word: "Queued" };
    return { tone: j.status === "failed" ? "bad" : j.status === "completed" ? "ok" : "ink", word: humanize(j.status), error: j.error };
  };
</script>

{#snippet feedback(f: GuardFeedback)}
  <div class="outcome" role="alert">
    <p class="r-state"><StatusMark tone="bad" />{f.title}</p>
    {#if f.lines.length}
      <ul>
        {#each f.lines as line, i (i)}<li>{line}</li>{/each}
      </ul>
    {/if}
    {#if f.hint}<p class="r-note">{f.hint}</p>{/if}
  </div>
{/snippet}

{#snippet job(jobId: string | null)}
  {@const j = jobState(jobId)}
  <span class="job">
    {#if j}
      <span class="r-state"><StatusMark tone={j.tone} />Job {j.word.toLowerCase()}</span> <code>{jobId}</code>
    {:else}
      <span class="muted">Not queued again: an identical job is already waiting.</span>
    {/if}
  </span>
  {#if j?.error}<p class="r-err">{j.error}</p>{/if}
{/snippet}

<section class="r-section" aria-labelledby="{uid}-h">
  <header class="r-head">
    <h2 id="{uid}-h">Manual triggers</h2>
    {#if queueOffline || modelUnavailable}
      <div class="offline" role="status">
        <span>{queueOffline ? "Start the workflow engine to queue crawls or refreshes." : "The model is unavailable. You can still crawl the website."}</span>
        <Button size="sm" disabled={c.apiHealth.loading} onclick={c.apiHealth.load}>Check again</Button>
      </div>
    {/if}
    <p class="r-sub">
      {#if queueOffline}Saved pages and reviews are still available.
      {:else if move === null && awaiting}
        {plural(awaiting, "run")} already {awaiting === 1 ? "waits" : "wait"} for your review. <a href={router.href("inbox")}>Review {awaiting === 1 ? "it" : "them"} in the inbox</a> before
        starting more.
      {:else if move === null && executing}
        {plural(executing, "run")} {executing === 1 ? "is" : "are"} running now. Its steps are in the log above.
      {:else}
        Start a crawl or a refresh outside the weekly schedule.
      {/if}
    </p>
  </header>

  <div class="r-surface">
    <form class="trigger" onsubmit={submitCrawl} aria-labelledby="{uid}-crawl">
      <div class="row">
        <h3 id="runs-crawl-trigger" tabindex="-1"><span id="{uid}-crawl">Crawl</span></h3>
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
          <span>URLs or paths on this site, one per line</span>
          <textarea rows="3" bind:value={crawlText} placeholder="/pricing&#10;https://example.com/guides/getting-started" spellcheck="false"></textarea>
          <span class="r-note" class:over={crawlUrls.length > MAX_CRAWL_URLS}>
            {plural(crawlUrls.length, "URL")}{crawlUrls.length > MAX_CRAWL_URLS ? `; the limit is ${MAX_CRAWL_URLS}` : ""}
          </span>
        </label>
      {/if}
      <ul class="consequences">
        <li>
          {crawlMode === "urls"
            ? "Fetches only these pages, politely and within robots.txt."
            : "Reads public pages from the sitemap within the crawl limits and robots.txt rules."}
        </li>
        <li>Spends no LLM budget and changes nothing on the site.</li>
        <li>
          {#if lastCrawlAt}Last crawl {relTime(lastCrawlAt)}{crawlStale ? ", which is stale: refreshes may draft against old text." : "."}{:else}This site has never been crawled.{/if}
          {#if coverage}
            <br />Latest scan · {coverage.stored} of {coverage.discovered} imported · {coverage.failed} failed · {coverage.blocked} blocked · {coverage.omitted} over limit
          {/if}
        </li>
      </ul>
      <div class="go">
        <Button type="submit" variant={move === "crawl" ? "primary" : "secondary"} busy={crawlBusy} disabled={queueOffline || crawlInvalid} data-testid="crawl-start">
          {crawlMode === "urls" ? `Crawl ${plural(crawlUrls.length, "URL")}` : "Crawl the sitemap"}
        </Button>
      </div>
      {#if crawlError}{@render feedback(crawlError)}{/if}
      {#if crawlResult}
        <div class="outcome" role="status">
          <p class="r-state">
            <StatusMark tone="ok" />Crawl queued: {crawlResult.scope === "urls" ? plural(crawlResult.urls?.length ?? 0, "URL") : "the full sitemap"}.
          </p>
          {@render job(crawlResult.jobId)}
          {#if c.lastCrawl && crawlJob}
            <p class="r-note">
              Crawl {c.lastCrawl.status}{c.lastCrawl.pages !== undefined ? `, ${plural(c.lastCrawl.pages, "page")}` : ""}
              {relTime(c.lastCrawl.at)}{c.lastCrawl.error ? `: ${c.lastCrawl.error}` : ""}.
            </p>
          {/if}
        </div>
      {/if}
    </form>

    <form class="trigger" onsubmit={submitRefresh} aria-labelledby="{uid}-refresh">
      <div class="row">
        <h3 id="runs-refresh-trigger" tabindex="-1"><span id="{uid}-refresh">Refresh</span></h3>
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
        <div class="row start">
          <span id="{uid}-n">Pages to refresh</span>
          <Segmented label="Pages to refresh" options={Array.from({ length: MAX_TOP }, (_, i) => ({ value: String(i + 1) as typeof topN, label: String(i + 1) }))} bind:value={topN} />
        </div>
        <div class="preview" aria-live="polite">
          {#if preview.error && !preview.data}
            <p class="r-note">The prioritizer's picks didn't load: {errorMessage(preview.error)}</p>
          {:else if preview.data}
            {#if preview.data.selected.length}
              <p class="r-note">The prioritizer would pick, right now:</p>
              <ol>
                {#each preview.data.selected as s (s.pageId)}
                  <li><span class="pth">{pathOf(s.url)}</span> <span class="r-note num">priority {s.score.toFixed(2)} of 1</span></li>
                {/each}
              </ol>
              {#if preview.data.selected.length < topCount}
                <p class="r-note">Only {plural(preview.data.selected.length, "page")} {preview.data.selected.length === 1 ? "is" : "are"} eligible. See the page ranking for exclusions.</p>
              {/if}
            {:else}
              <p class="r-note">
                {#if preview.data.ranked.some((r) => r.breakdown.exclusionReasons.includes("insufficient_evidence"))}
                  No batch is ready. Some pages lack a clear search or AI visibility signal. Choose Specific page to assess one manually.
                {:else if preview.data.ranked.length}The ranked pages are currently excluded. <a href={router.href("aeo", null, { section: "priorities" })}>See why in AEO &amp; priorities</a>.
                {:else}No editorial pages are ranked yet. Choose Specific page to inspect a crawled page.{/if}
              </p>
              <Button size="sm" busy={preview.loading} onclick={preview.load}>Recheck ranking</Button>
            {/if}
            <p class="r-note">Selected search mode · {preview.data.gscModeLabel}</p>
          {:else}
            <p class="r-note">Asking the prioritizer…</p>
          {/if}
        </div>
      {:else}
        <label class="field">
          <span>Page id, URL or path</span>
          <input type="text" bind:value={pageInput} list="{uid}-pages" placeholder="Choose a crawled page or enter its path" spellcheck="false" autocomplete="off" />
          <datalist id="{uid}-pages">
            {#each resolved.data?.options ?? [] as option (option.id)}
              <option value={option.path}>{option.title || option.path}</option>
            {/each}
          </datalist>
        </label>
        {#if pageInput.trim() && !target}
          <p class="r-err">Use a page from {workspace.current?.siteUrl} or enter its path.</p>
        {:else if target?.kind === "path"}
          <div class="preflight" aria-live="polite">
            {#if match}
              {#if match.page}
                {@const p = match.page}
                <p><span class="pth">{p.path}</span> <span class="muted">{p.title ?? ""}</span></p>
                <ul class="flags">
                  {#if p.locked}<li class="r-state"><StatusMark tone="bad" />Locked{p.lockReason ? ` (${p.lockReason})` : ""}: the guard will refuse it</li>{/if}
                  {#if p.inCooldown}<li class="r-state"><StatusMark tone="review" />In cooldown until {dateTime(p.cooldownEndsAt)}</li>{/if}
                  {#if p.activeRun}<li class="r-state"><StatusMark tone="review" />Already has a run ({humanize(p.activeRun.state).toLowerCase()})</li>{/if}
                  {#if !p.locked && !p.inCooldown && !p.activeRun}<li class="r-state"><StatusMark tone="ok" />Eligible</li>{/if}
                </ul>
              {:else}
                <p class="r-note">No crawled page at {match.path}. Crawl it first.</p>
              {/if}
            {:else if resolved.error}
              <p class="r-note">The page lookup failed: {errorMessage(resolved.error)}</p>
            {/if}
          </div>
        {:else if target?.kind === "id"}
          <p class="r-note">A page id. The guard checks locks, cooldown and active runs when you start.</p>
        {/if}
        <label class="check">
          <input type="checkbox" bind:checked={overrideCooldown} />
          Override the refresh cooldown for this page
        </label>
      {/if}

      <ul class="consequences">
        <li>
          Assesses up to {plural(runsToStart, "page")}. The agent explains when no change is needed and verifies any edits it proposes.
        </li>
        <li>
          Uses your configured model account. API credentials can incur usage charges.
          {#if avg}
            Prior runs averaged <span class="num">{usd2(avg.avgUsd)}</span> in usage value per page, including estimates, across {plural(avg.runs, "refresh run")}{#if runsToStart > 1},
              about <span class="num">{usd2(avg.avgUsd * runsToStart)}</span> for {runsToStart} pages{/if}.
          {/if}
        </li>
        <li>You review proposed edits before publishing.</li>
      </ul>
      <DailyRequests {usage} refresh expected={runsToStart} />

      <div class="go">
        <Button
          type="submit"
          variant={move === "refresh" ? "primary" : "secondary"}
          busy={refreshBusy}
          disabled={queueOffline || modelUnavailable || unavailableTarget || usage.blocked()}
          data-testid="refresh-start"
        >
          {runsToStart > 1 ? `Refresh ${runsToStart} pages` : "Refresh 1 page"}
        </Button>
      </div>

      {#if refreshError}{@render feedback(refreshError)}{/if}
      {#if refreshResult}
        <div class="outcome" role="status">
          <p class="r-state"><StatusMark tone="ok" />{plural(refreshResult.started.length, "refresh", "refreshes")} started. The step log follows the first one.</p>
          <ul class="started">
            {#each refreshResult.started as s (s.runId)}
              <li>
                <span class="pth">{pathOf(s.url)}</span>
                <button type="button" class="linkish" onclick={() => c.selectRun(s.runId)}>Open run <code>{s.runId.slice(0, 8)}</code></button>
                {@render job(s.jobId)}
              </li>
            {/each}
          </ul>
          {#if refreshResult.skipped.length}
            <p class="r-note">Skipped:</p>
            <ul>
              {#each refreshResult.skipped as s (s.pageId)}<li>{pathOf(s.url)}: {s.reasons.join("; ")}</li>{/each}
            </ul>
          {/if}
          {#if refreshResult.warnings.length}
            <ul>
              {#each refreshResult.warnings as w, i (i)}<li>{w}</li>{/each}
            </ul>
          {/if}
        </div>
      {/if}
    </form>
  </div>
</section>

<style>
  .offline { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); color: var(--review); }
  .trigger {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) var(--s-5) var(--s-5);
  }
  .trigger + .trigger {
    border-top: 1px solid var(--line);
  }
  h3 {
    font-size: var(--t-ui);
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-2) var(--s-3);
    flex-wrap: wrap;
  }
  .row.start {
    justify-content: flex-start;
  }
  .field {
    display: grid;
    gap: var(--s-1);
  }
  .field textarea,
  .field input {
    width: 100%;
  }
  .pth {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .over {
    color: var(--bad);
  }
  .check {
    display: flex;
    gap: var(--s-2);
    align-items: center;
    min-height: 32px;
  }
  .consequences {
    margin: 0;
    padding-left: var(--s-5);
    display: grid;
    gap: 2px;
    color: var(--text-2);
    max-width: var(--measure);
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
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .flags li {
    white-space: normal;
  }
  .go {
    display: flex;
    justify-content: flex-start;
  }
  .outcome {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    overflow-wrap: anywhere;
  }
  .outcome .r-state {
    white-space: normal;
  }
  .outcome ul {
    margin: 0;
    padding-left: var(--s-5);
  }
  .outcome .started {
    list-style: none;
    padding: 0;
    display: grid;
    gap: var(--s-1);
  }
  .started li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-3);
    align-items: center;
  }
  .job {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    align-items: center;
    font-size: var(--t-meta);
  }
  @media (max-width: 599px) {
    .trigger {
      padding: var(--s-4);
    }
  }
  @media (pointer: coarse) {
    .check {
      min-height: 44px;
    }
  }
</style>
