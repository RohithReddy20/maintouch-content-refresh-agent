<script lang="ts">
  import { TERMINAL_RUN_STATES } from "@maintouch/shared";
  import { onDestroy, tick } from "svelte";
  import { getPage, getPriorities, listPages, startRefresh, errorMessage } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { reasonText, suggestedCheck } from "../aeo/priority";
  import ModelReadiness from "../onboarding/ModelReadiness.svelte";
  import { dailyRequests } from "$lib/daily-requests.svelte";
  import DailyRequests from "$lib/ui/DailyRequests.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import { displayTitle } from "./logic";

  const site = workspace.current!;
  const initial = router.query.draft;
  let selected = $state(initial === "pick" ? "" : initial);
  let q = $state("");
  let offset = $state(0);
  let busy = $state(false);
  let queueBlocked = $state(false);
  let error = $state("");
  let disposed = false;
  let search = $state<HTMLInputElement>();
  let heading = $state<HTMLElement>();
  const shortlist = resource(signal => getPriorities(site.id, { limit: 3 }, signal));
  const pages = resource(async signal => {
    const term = q.trim();
    const result = await listPages(site.id, { q: term || undefined, limit: 10, offset }, signal);
    return { ...result, term };
  });
  const page = resource(signal => getPage(site.id, selected!, signal));
  const recommendation = $derived(shortlist.data?.selected.find(r => r.pageId === selected));
  const activeRun = $derived(page.data?.runs.find(run => !TERMINAL_RUN_STATES.includes(run.state)));
  const ready = $derived(page.data?.page.id === selected && !page.loading && !page.error);
  let overrideCooldown = $state(false);
  const usage = dailyRequests(() => site.id, () => !!selected && !busy);
  const unavailable = $derived(queueBlocked || usage.blocked() || !ready || !!activeRun || page.data?.locks.locked || (page.data?.cooldown.inCooldown && !overrideCooldown));
  $effect(() => {
    if (initial === "pick") void shortlist.load();
  });
  $effect(() => {
    if (selected) {
      void page.load();
      return;
    }
    const term = q;
    void offset;
    const timer = setTimeout(() => void pages.load(), term ? 200 : 0);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    if (search) search.focus();
    if (heading) heading.focus();
  });
  onDestroy(() => {
    disposed = true;
    shortlist.abort();
    pages.abort();
    page.abort();
  });
  function close() { router.setQuery({ draft: null }); }
  function choose(id: string) {
    error = "";
    overrideCooldown = false;
    selected = id;
  }
  async function start() {
    if (!selected || busy || unavailable) return;
    busy = true;
    error = "";
    try {
      const result = await startRefresh(site.id, { pageId: selected, ...(overrideCooldown ? { overrideCooldown: true } : {}) });
      const run = result.started[0];
      if (!run) throw new Error(result.warnings[0] || "No draft was started.");
      if (disposed) return;
      router.go("inbox", run.runId, { filter: "all" });
      await tick();
      workspace.reload();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal open title={selected ? "Confirm refresh" : "New refresh"} onclose={close} testid="new-refresh" width="570px">
  <div class="picker">
    {#if selected}
      <ModelReadiness purpose="refresh" bind:blocked={queueBlocked} />
      <DailyRequests {usage} refresh />
      {#if page.error}
        <ErrorNotice error={page.error} retry={page.load} />
      {:else if ready && page.data}
        {@const info = page.data}
        <div class="picked">
          <span class="meta muted">{site.name}</span>
          <h3 bind:this={heading} tabindex="-1">{displayTitle(info.page.title) || info.page.path}</h3>
          <a href={info.page.url} target="_blank" rel="noopener noreferrer">{info.page.path} ↗</a>
        </div>
        {#if recommendation}<p>{reasonText(recommendation.breakdown, site.name)}. {suggestedCheck(recommendation.breakdown)}</p>{/if}
        {#if activeRun}
          <p>This page already has a refresh. <a href={router.href("inbox", activeRun.id, { filter: "all" })}>View the run</a>.</p>
        {:else if info.locks.locked}
          <p class="bad-text">This page is locked. {info.locks.lockReason ?? "Choose another page."}</p>
        {:else if info.cooldown.inCooldown}
          <p class="review-text">Automatic checks pause for {info.cooldown.daysRemaining} more days. Starting another refresh uses model calls.</p>
          <label><input type="checkbox" bind:checked={overrideCooldown} /> Check this page again before the cooldown ends</label>
        {:else}
          <p>This uses model calls to check one page and draft changes if needed. You review the wording and sources before anything is published.</p>
          {#if info.locks.lockedSections.length}<p class="muted">Locked sections will stay unchanged.</p>{/if}
        {/if}
      {:else}
        <Loading label="Checking page availability" />
      {/if}
      {#if error}<p role="alert" class="bad-text">{error}</p>{/if}
    {:else}
      <p>Choose a page to check for outdated content. You’ll confirm before a model runs.</p>
      <input type="search" bind:this={search} bind:value={q} oninput={() => offset = 0} placeholder="Search by title, heading or path" aria-label="Search pages" />
      {#if !q && !offset && shortlist.data?.selected.length}
        <h3>Recommended pages</h3>
        {#each shortlist.data.selected as item (item.pageId)}
          <button class="choice" onclick={() => choose(item.pageId)}>
            <strong>{displayTitle(item.title) || item.url}</strong>
            <small>{reasonText(item.breakdown, site.name)}</small>
          </button>
        {/each}
      {/if}
      <h3>{q ? "Search results" : "Crawled pages"}</h3>
      {#if pages.error}
        <ErrorNotice error={pages.error} retry={pages.load} />
      {:else if !pages.data || pages.loading || pages.data.term !== q.trim() || pages.data.offset !== offset}
        <Loading label="Finding pages" lines={2} />
      {:else}
        {@const list = pages.data}
        {#if list.total > list.limit}
          <div class="pager">
            <Button size="sm" disabled={!offset} onclick={() => offset -= list.limit}>Previous</Button>
            <span aria-live="polite">{offset + 1}–{offset + list.items.length} of {list.total}</span>
            <Button size="sm" disabled={offset + list.items.length >= list.total} onclick={() => offset += list.limit}>Next</Button>
          </div>
        {/if}
        {#each list.items as item (item.id)}
          {@const reason = item.activeRun ? "Run in progress" : item.locked ? "Locked" : item.inCooldown ? "In cooldown" : ""}
          <button class="choice" disabled={!!reason} onclick={() => choose(item.id)}>
            <strong>{displayTitle(item.title) || item.path}</strong>
            <small>{item.path}{reason ? " · " + reason : ""}</small>
          </button>
        {:else}
          <p role="status">No pages found. Try a shorter search or <a href={router.href("runs", null, { action: "crawl" })}>crawl more pages</a>.</p>
        {/each}
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <Button disabled={busy} onclick={close}>Cancel</Button>
    {#if selected}
      {#if initial === "pick"}<Button variant="ghost" disabled={busy} onclick={() => choose("")}>Change page</Button>{/if}
      <Button variant="primary" {busy} disabled={unavailable} onclick={start}>Start refresh</Button>
    {/if}
  {/snippet}
</Modal>

<style>
  .picker { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
  input { min-width: 0; width: 100%; min-height: 44px; font-size: 16px; }
  h3 { margin-top: 4px; }
  .picked { background: var(--canvas); padding: 18px; border-radius: var(--r-2); }
  .picked h3 { margin: 5px 0 10px; font-size: 19px; }
  .pager { display: flex; align-items: center; justify-content: space-between; font-size: var(--t-meta); }
  .choice { display: grid; gap: 3px; background: white; text-align: left; padding: 12px; border: 1px solid var(--line); border-radius: var(--r-1); }
  .choice:hover:not(:disabled) { background: var(--signal-tint); border-color: var(--signal-line); }
  .choice small { color: var(--text-2); font-size: var(--t-meta); }
  .choice:disabled { color: var(--text-2); background: var(--canvas); }
</style>
