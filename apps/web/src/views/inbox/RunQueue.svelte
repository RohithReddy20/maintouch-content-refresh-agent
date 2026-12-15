<script lang="ts">
  import type { RunListItem } from "$lib/api";
  import { dateTime, plural } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { RUN_PAGE_SIZE, age, displayTitle, decisionLoad, blockedEdits, QUEUE_FILTER_LABELS, QUEUE_FILTERS, QUEUE_GROUP_LABELS, type QueueFilter, type QueueGroup } from "./logic";

  /**
   * The ranked queue (research-products.md "Inbox queue row"): each row says what the page is, how much deciding it
   * takes, why it ranks where it does, and how old it is. Selection is a wash and a 2px ink bar, never motion (R1).
   */
  let {
    runs,
    groups,
    filter,
    counts,
    selectedId,
    term,
    offset,
    selection,
    onfind,
    held,
    narrow,
    stale = false,
    onfilter,
    onshowheld,
    onopen,
  }: {
    runs: Resource<{ items: RunListItem[]; total: number }>;
    /** Rows in display order; `group` is null outside the awaiting filter. */
    groups: { group: QueueGroup | null; items: RunListItem[] }[];
    filter: QueueFilter;
    counts: Record<QueueFilter, number | null>;
    selectedId: string | null;
    term: string;
    offset: number;
    selection: Record<string, string | null>;
    onfind: (term: string, offset?: number) => void;
    /** Runs that arrived over SSE, held behind a control so nothing shifts under the pointer (R8). */
    held: number;
    narrow: boolean;
    /** The loaded list belongs to another filter (a switch is in flight). */
    stale?: boolean;
    onfilter: (f: QueueFilter) => void;
    onshowheld: () => void;
    onopen: (id: string) => void;
  } = $props();

  const options = $derived(QUEUE_FILTERS.map((f) => ({ value: f, label: QUEUE_FILTER_LABELS[f], count: term ? null : counts[f] })));
  const shown = $derived(groups.reduce((n, g) => n + g.items.length, 0));
  const count = $derived(counts[filter] ?? shown);
  let field = $state<HTMLInputElement>();
  const total = $derived(stale ? 0 : runs.data?.total ?? 0);
  const lastOffset = $derived(Math.max(0, Math.ceil(total / RUN_PAGE_SIZE) - 1) * RUN_PAGE_SIZE);

  const heading = $derived.by(() => {
    if (filter === "awaiting_approval") return count === 0 ? "Nothing waits for you" : `${plural(count, "refresh", "refreshes")} ${count === 1 ? "waits" : "wait"} for you`;
    if (filter === "published") return plural(count, "delivery record");
    if (filter === "rejected") return plural(count, "rejected run");
    if (filter === "no_changes") return plural(count, "assessment without edits", "assessments without edits");
    if (filter === "failed") return plural(count, "failed run");
    return plural(count, "run");
  });

  const claimsLine = (r: RunListItem) => {
    const total = r.claims.verified + r.claims.needs_review + r.claims.ungrounded;
    if (r.state === "awaiting_approval" && r.hunks.edited) return "Saved wording needs sign-off";
    if (!total) return "No checked claims";
    if (r.claims.ungrounded) return `${r.claims.verified} of ${total} verified, ${r.claims.ungrounded} ungrounded`;
    return `${r.claims.verified} of ${total} claims verified`;
  };
</script>

<aside class="queue" aria-labelledby="queue-h" data-queue>
  <header class:narrow>
    <div class="queue-top">
      <svelte:element this={selectedId ? "h2" : "h1"} id="queue-h" class="queue-title">Review inbox</svelte:element>
      <Button size="sm" aria-haspopup="dialog" onclick={() => router.setQuery({ draft: "pick" })}><span aria-hidden="true">＋</span> New refresh</Button>
    </div>
    {#if !term}
      <p class="lede">{filter === "awaiting_approval" ? count ? `${plural(count, "draft")} to review. Check the sources and decide which edits to keep.` : "Review suggested changes before publishing." : heading + "."}</p>
    {/if}
    <Segmented {options} controlled value={filter} label="Filter runs by state" testidPrefix="run-filter" onchange={onfilter} />
    {#if counts.all !== 0 || term || offset || total}
      <form role="search" aria-label="Find a run" onsubmit={event => {
        event.preventDefault();
        if (field && (field.value.trim() !== term || offset)) onfind(field.value);
      }}>
        <input type="search" bind:this={field} value={term} maxlength="200" aria-label="Page title or path" placeholder="Page title or path" />
        <Button type="submit" size="sm">Search</Button>
      </form>
    {/if}
    {#if term}
      <div class="summary">
        <span aria-live="polite">{stale || runs.error ? "Search" : plural(total, "match", "matches")} for “{term}”</span>
        <Button size="sm" variant="ghost" onclick={() => onfind("")}>Clear</Button>
      </div>
    {/if}
    {#if !stale && (offset || total > RUN_PAGE_SIZE)}
      <nav aria-label="Run pages">
        <Button size="sm" disabled={!offset || runs.loading}
          onclick={() => onfind(term, Math.min(lastOffset, offset - RUN_PAGE_SIZE))}>← Newer</Button>
        <span aria-live="polite" class="num">{offset >= total ? "End of list" : `${offset + 1}–${Math.min(total, offset + RUN_PAGE_SIZE)} of ${total}`}</span>
        <Button size="sm" disabled={offset >= lastOffset || runs.loading}
          onclick={() => onfind(term, offset + RUN_PAGE_SIZE)}>Older →</Button>
      </nav>
    {/if}
  </header>

  {#if runs.error}
    <div class="pad"><ErrorNotice error={runs.error} retry={runs.load} /></div>
  {:else if !runs.data || stale}
    <div class="pad"><Loading label="Loading runs" lines={5} /></div>
  {:else if shown === 0 && held === 0}
    {#if offset}
      <EmptyState title="No more runs on this page">
        <Button size="sm" onclick={() => onfind(term)}>Show newest results</Button>
      </EmptyState>
    {:else if term}
      <EmptyState title="No matches in this view">
        {#if filter !== "all"}
          <Button size="sm" onclick={() => onfilter("all")}>Search all states</Button>
        {:else}
          Try a shorter title or part of the page path.
        {/if}
      </EmptyState>
    {:else if counts.all === 0 || filter === "awaiting_approval"}
      <EmptyState title={counts.all === 0 ? "Start your first refresh" : "All caught up"}>
        {#if narrow}
          Choose a page to draft changes. You’ll check each edit here.
          <p class="show-all"><Button variant="primary" onclick={() => router.setQuery({ draft: "pick" })}>Choose a page</Button></p>
        {:else}
          New drafts appear in this list when they’re ready.
        {/if}
      </EmptyState>
    {:else}
      <EmptyState title={filter === "all" ? "No refresh runs yet." : filter === "no_changes" ? "No unchanged assessments yet" : `No ${QUEUE_FILTER_LABELS[filter].toLowerCase()} runs.`}>
        {#if filter === "all"}
          Start a refresh from <a href={router.href("runs", null, { action: "refresh" })}>Runs & reliability</a>.
        {:else}
          {#if filter === "published"}<p>Approve edits on a run, then publish it.</p>
          {:else if filter === "rejected"}<p>Runs you reject land here with their reason.</p>
          {:else if filter === "no_changes"}<p>When a page needs no changes, you can read the explanation here.</p>
          {:else}<p>Runs that stop with an error appear here.</p>{/if}
          <p class="show-all"><Button size="sm" onclick={() => onfilter("all")}>Show all runs</Button></p>
        {/if}
      </EmptyState>
    {/if}
  {:else}
    {#if held > 0}
      <button type="button" class="held" onclick={onshowheld}>
        <span class="px" aria-hidden="true"></span>{plural(held, "new run")}. Show {held === 1 ? "it" : "them"}
      </button>
    {/if}
    {#each groups as g (g.group ?? "all")}
      <section class="group" aria-labelledby={g.group ? `qg-${g.group}` : undefined} aria-label={g.group ? undefined : "Runs"}>
        {#if g.group}
          <svelte:element this={narrow ? "h2" : "h3"} id="qg-{g.group}" class="group-h">{QUEUE_GROUP_LABELS[g.group]} <span class="num">{g.items.length}</span></svelte:element>
        {/if}
        <ul class="list">
          {#each g.items as r (r.id)}
            {@const blocked = blockedEdits(r)}
            <li>
              <a
                class="item"
                class:selected={r.id === selectedId}
                href={router.href("inbox", r.id, selection)}
                aria-current={r.id === selectedId ? "true" : undefined}
                data-testid="run-item"
                data-run-id={r.id}
                data-state={r.state}
                onclick={() => onopen(r.id)}
              >
                <span class="row1">
                  <span class="path" title={r.page.path}>{displayTitle(r.page.title) || r.page.path}</span>
                  <span class="age num" title={dateTime(r.createdAt)}><span class="visually-hidden">Drafted </span>{age(r.createdAt)}<span class="visually-hidden"> ago</span></span>
                </span>
                {#if term}<span class="match-path">{r.page.path}</span>{/if}
                <span class="row2">
                  <span class="load" class:warn-text={blocked > 0 && r.state === "awaiting_approval"}>{decisionLoad(r)}</span>
                </span>
                {#if r.state !== "no_changes" && r.state !== "failed"}
                  <span class="row3">
                    {#if r.state === "publishing" || r.state === "published"}
                      <span class="claims">{r.hunks.approved} included · {r.hunks.edited + r.hunks.pending} left out</span>
                    {:else}
                      <span class="claim-pixels" aria-hidden="true">
                        <PixelStrip
                          size="xs"
                          max={14}
                          counts={{ ok: r.claims.verified, review: r.claims.needs_review, bad: r.claims.ungrounded }}
                          label="Claims: {r.claims.verified} verified, {r.claims.needs_review} need review, {r.claims.ungrounded} ungrounded"
                        />
                      </span>
                      <span class="claims">{claimsLine(r)}</span>
                    {/if}
                  </span>
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if offset < lastOffset}
      <div class="more">
        <Button disabled={runs.loading} onclick={() => onfind(term, offset + RUN_PAGE_SIZE)}>Show older runs →</Button>
      </div>
    {/if}
  {/if}
</aside>

<style>
  .claim-pixels { display: inline-flex; align-items: center; flex: none; }
  .queue {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  header {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-2);
    padding: var(--s-5) var(--s-4) var(--s-3);
    border-bottom: 1px solid var(--line);
  }
  header.narrow {
    padding: var(--s-5) var(--s-4) var(--s-4);
  }
  .queue-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px; }
  .queue-title { font-size: 19px; letter-spacing: -0.035em; }
  .lede {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .narrow .lede {
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
  }
  header :global(.seg) {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  header :global(.seg button) { justify-content: center; flex-wrap: wrap; padding-inline: 3px; gap: 0 4px; }
  form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--s-2); }
  form input { width: 100%; min-width: 0; }
  nav, .summary { display: flex; flex-wrap: wrap; gap: var(--s-1); justify-content: space-between; align-items: center; }
  nav, .summary, .match-path { font-size: var(--t-meta); color: var(--text-2); overflow-wrap: anywhere; }
  .summary span { flex: 1; min-width: 0; }
  .pad {
    padding: var(--s-4);
  }
  .show-all {
    margin-top: var(--s-3);
  }
  .held {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    width: 100%;
    min-height: 40px;
    padding: 0 var(--s-4);
    border: 0;
    border-bottom: 1px solid var(--line);
    background: var(--wash);
    font-weight: 500;
    text-align: left;
  }
  .held .px {
    background: var(--signal);
  }
  @media (hover: hover) and (pointer: fine) {
    .held:hover {
      background: var(--wash-strong);
    }
  }
  .group-h { padding: 18px 17px 7px; font-size: 12px; font-weight: 600; color: var(--text-2); }
  .group-h .num { margin-left: 4px; }
  .list { list-style: none; padding: 0 8px; margin: 0; }
  .item {
    display: grid;
    gap: 5px;
    padding: 13px 11px;
    margin-bottom: 3px;
    text-decoration: none;
    border-radius: 8px;
    border: 1px solid transparent;
    border-bottom-color: var(--line);
  }
  .item:hover { background: var(--canvas); }
  .item.selected { background: #fff3e9; border-color: var(--signal-line); box-shadow: inset 3px 0 var(--signal); }
  .row1, .row2, .row3 { display: flex; gap: 8px; min-width: 0; align-items: baseline; }
  .row3 { align-items: center; flex-wrap: wrap; }
  .path { font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
  .row3, .age, .row2 { color: var(--text-2); font-size: var(--t-meta); line-height: var(--lh-meta); }
  .age { margin-left: auto; white-space: nowrap; }
  .load { font-weight: 500; }
  .more { padding: var(--s-4); }
  @media (max-width: 899px) {
    .queue-title { font-size: 22px; }
    .path { font-size: var(--t-read); }
    .list { padding: 0 12px; }
    .item { padding: 14px 6px; }
  }
  @media (max-width: 365px), (min-width: 900px) and (max-width: 1399px) {
    header :global(.seg button) { gap: 3px; padding-inline: 5px; }
  }
</style>
