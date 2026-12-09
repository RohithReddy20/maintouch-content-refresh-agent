<script lang="ts">
  import type { RunListItem } from "$lib/api";
  import { dateTime, plural, usd } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { age, decisionLoad, blockedEdits, priorityLabel, QUEUE_FILTER_LABELS, QUEUE_FILTERS, QUEUE_GROUP_LABELS, type QueueFilter, type QueueGroup } from "./logic";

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
    /** Runs that arrived over SSE, held behind a control so nothing shifts under the pointer (R8). */
    held: number;
    narrow: boolean;
    /** The loaded list belongs to another filter (a switch is in flight). */
    stale?: boolean;
    onfilter: (f: QueueFilter) => void;
    onshowheld: () => void;
    onopen: (id: string) => void;
  } = $props();

  const options = $derived(QUEUE_FILTERS.map((f) => ({ value: f, label: QUEUE_FILTER_LABELS[f], count: counts[f] })));
  const shown = $derived(groups.reduce((n, g) => n + g.items.length, 0));
  const count = $derived(counts[filter] ?? shown);
  const filterParam = $derived(filter === "awaiting_approval" ? null : filter);

  const heading = $derived.by(() => {
    if (filter === "awaiting_approval") return count === 0 ? "Nothing waits for you" : `${plural(count, "refresh", "refreshes")} ${count === 1 ? "waits" : "wait"} for you`;
    if (filter === "published") return plural(count, "published run");
    if (filter === "rejected") return plural(count, "rejected run");
    return plural(count, "run");
  });

  const claimsLine = (r: RunListItem) => {
    const total = r.claims.verified + r.claims.needs_review + r.claims.ungrounded;
    if (!total) return "No factual claims";
    if (r.claims.ungrounded) return `${r.claims.verified} of ${total} verified, ${r.claims.ungrounded} ungrounded`;
    return `${r.claims.verified} of ${total} claims verified`;
  };
  const tone = (r: RunListItem) =>
    r.state === "awaiting_approval" ? "signal" : r.state === "published" ? "ok" : r.state === "rejected" || r.state === "failed" ? "bad" : "idle";
</script>

<aside class="queue" aria-labelledby="queue-h" data-queue>
  <header class:narrow>
    {#if narrow}
      <h1 id="queue-h" class="display">Inbox</h1>
      <p class="lede">{heading}{filter === "awaiting_approval" && count ? ", ranked by priority." : "."}</p>
    {:else}
      <h2 id="queue-h">{heading}</h2>
      {#if filter === "awaiting_approval" && count}<p class="lede">Ranked by priority. Press <kbd>J</kbd> and <kbd>K</kbd> to move.</p>{/if}
    {/if}
    <Segmented {options} value={filter} label="Filter runs by state" testidPrefix="run-filter" onchange={onfilter} />
  </header>

  {#if runs.error && !runs.data}
    <div class="pad"><ErrorNotice error={runs.error} retry={runs.load} /></div>
  {:else if !runs.data || stale}
    <div class="pad"><Loading label="Loading runs" lines={5} /></div>
  {:else if shown === 0 && held === 0}
    {#if filter === "awaiting_approval"}
      <EmptyState title="Nothing waits for you.">
        New refreshes land here, ranked by priority, when a run finishes drafting. Start one from <a href={router.href("runs")}>Runs & reliability</a>.
      </EmptyState>
    {:else}
      <EmptyState title={filter === "all" ? "No refresh runs yet." : `No ${QUEUE_FILTER_LABELS[filter].toLowerCase()} runs.`}>
        {#if filter === "all"}
          Start a refresh from <a href={router.href("runs")}>Runs & reliability</a>.
        {:else}
          <p>{filter === "published" ? "Approve edits on a run, then publish it." : "Runs you reject land here with their reason."}</p>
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
          <h3 id="qg-{g.group}" class="group-h">{QUEUE_GROUP_LABELS[g.group]} <span class="num">{g.items.length}</span></h3>
        {/if}
        <ul class="list">
          {#each g.items as r (r.id)}
            {@const blocked = blockedEdits(r)}
            <li>
              <a
                class="item"
                class:selected={r.id === selectedId}
                href={router.href("inbox", r.id, { filter: filterParam })}
                aria-current={r.id === selectedId ? "true" : undefined}
                data-testid="run-item"
                data-run-id={r.id}
                data-state={r.state}
                onclick={() => onopen(r.id)}
              >
                <span class="row1">
                  <span class="px {tone(r)}" aria-hidden="true"></span>
                  <span class="path">{r.page.path}</span>
                  <span class="age num" title={dateTime(r.createdAt)}><span class="visually-hidden">Drafted </span>{age(r.createdAt)}<span class="visually-hidden"> ago</span></span>
                </span>
                <span class="row2">
                  <span class="load" class:bad-text={blocked > 0 || r.state === "rejected" || r.state === "failed"}>{decisionLoad(r)}</span>
                  {#if r.state === "awaiting_approval" || filter === "all"}<span class="prio num">{priorityLabel(r.priorityScore)}</span>{/if}
                </span>
                <span class="row3">
                  <PixelStrip
                    size="xs"
                    max={14}
                    counts={{ ok: r.claims.verified, review: r.claims.needs_review, bad: r.claims.ungrounded }}
                    label="Claims: {r.claims.verified} verified, {r.claims.needs_review} need review, {r.claims.ungrounded} ungrounded"
                  />
                  <span class="claims">{claimsLine(r)}</span>
                  <span class="cost num" title="LLM cost of this run">{usd(r.costUsd)}{r.costIsEstimate ? " est." : ""}</span>
                </span>
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if runs.data.total > runs.data.items.length}
      <p class="more">Showing the first {runs.data.items.length} of {plural(runs.data.total, "run")}.</p>
    {/if}
  {/if}
</aside>

<style>
  .queue {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  header {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-5) var(--s-4) var(--s-3);
    border-bottom: 1px solid var(--line);
  }
  header.narrow {
    padding: var(--s-5) var(--s-4) var(--s-4);
  }
  h2 {
    font-size: var(--t-read);
  }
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
    justify-self: start;
    margin-top: var(--s-1);
  }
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
  .group-h {
    padding: var(--s-3) var(--s-4) var(--s-1);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 600;
    color: var(--text-2);
  }
  .group-h .num {
    font-weight: 400;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .item {
    display: grid;
    gap: 3px;
    padding: var(--s-3) var(--s-4) var(--s-3) calc(var(--s-4) - 2px);
    border-left: 2px solid transparent;
    border-bottom: 1px solid var(--line);
    color: var(--ink);
    text-decoration: none;
    transition: background-color var(--d-hover) var(--ease-out);
  }
  .group:first-of-type .list li:first-child .item,
  .held + .group .list li:first-child .item {
    border-top: 0;
  }
  @media (hover: hover) and (pointer: fine) {
    .item:hover {
      background: var(--wash);
    }
  }
  .item.selected {
    background: var(--wash);
    border-left-color: var(--ink);
  }
  .item:focus-visible {
    outline-offset: -2px;
  }
  .row1,
  .row2,
  .row3 {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    min-width: 0;
  }
  .px {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
  }
  .px.signal {
    background: var(--signal);
  }
  .px.ok {
    background: var(--ok-fill);
  }
  .px.bad {
    background: var(--bad-fill);
  }
  .px.idle {
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .path {
    flex: 1;
    min-width: 0;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .age {
    flex: none;
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .row2 {
    padding-left: calc(8px + var(--s-2));
    justify-content: space-between;
  }
  .load {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bad-text {
    color: var(--bad);
  }
  .prio {
    flex: none;
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .row3 {
    padding-left: calc(8px + var(--s-2));
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .claims {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cost {
    flex: none;
  }
  .more {
    padding: var(--s-3) var(--s-4);
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  @media (pointer: coarse) {
    .item {
      padding-top: var(--s-4);
      padding-bottom: var(--s-4);
    }
  }
</style>
