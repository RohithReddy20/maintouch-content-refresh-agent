<script lang="ts">
  import type { RunListItem } from "$lib/api";
  import { humanize, int, plural, usd } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { gateBadge, QUEUE_FILTER_LABELS, QUEUE_FILTERS, type QueueFilter } from "./logic";

  let {
    runs,
    filter,
    counts,
    selectedId,
    onfilter,
  }: {
    runs: Resource<{ items: RunListItem[]; total: number }>;
    filter: QueueFilter;
    counts: Record<QueueFilter, number | null>;
    selectedId: string | null;
    onfilter: (f: QueueFilter) => void;
  } = $props();

  const options = $derived(QUEUE_FILTERS.map((f) => ({ value: f, label: QUEUE_FILTER_LABELS[f], count: counts[f] })));
  const items = $derived(runs.data?.items ?? []);

  const EMPTY: Record<QueueFilter, string> = {
    awaiting_approval: "Nothing awaiting approval",
    published: "Nothing published yet",
    rejected: "No rejected runs",
    all: "No refresh runs yet",
  };
</script>

<aside class="queue" aria-label="Run queue">
  <header>
    <h1 class="title">Approval inbox</h1>
    <Segmented {options} value={filter} label="Filter runs by state" testidPrefix="run-filter" onchange={onfilter} />
  </header>

  {#if runs.error && !runs.data}
    <div class="pad"><ErrorNotice error={runs.error} retry={runs.load} /></div>
  {:else if !runs.data}
    <div class="pad"><Loading label="Loading runs" lines={5} /></div>
  {:else if items.length === 0}
    <EmptyState title={EMPTY[filter]}>
      {#if filter === "awaiting_approval" || filter === "all"}
        Start a refresh from <a href={router.href("runs")}>Runs & reliability</a>. Drafts that finish the pipeline wait here for review.
      {:else if filter === "published"}
        Approve hunks on a run awaiting approval, then preview and publish it.
      {:else}
        Runs you reject land here with their reason.
      {/if}
    </EmptyState>
  {:else}
    <ul class="list">
      {#each items as r (r.id)}
        {@const gate = gateBadge(r)}
        <li>
          <a
            class="item"
            class:selected={r.id === selectedId}
            href={router.href("inbox", r.id, { filter: filter === "awaiting_approval" ? null : filter })}
            aria-current={r.id === selectedId ? "page" : undefined}
            data-testid="run-item"
            data-run-id={r.id}
            data-state={r.state}
          >
            <span class="row1">
              <span class="path">{r.page.path}</span>
              <span class="prio num" title="Priority score">{r.priorityScore !== null ? r.priorityScore.toFixed(2) : "—"}</span>
            </span>
            <span class="page-title">{r.page.title}</span>
            <span class="row3">
              {#if gate}
                <span class="gate" title="Hunks the approval gate clears versus blocks">
                  <span class="ok-text">{gate.clean} clean</span>{#if gate.blocked}<span class="sep" aria-hidden="true">·</span><span class="bad-text">{gate.blocked} blocked</span>{/if}
                </span>
              {:else}
                <Badge tone={r.state === "published" ? "ok" : r.state === "rejected" || r.state === "failed" ? "bad" : r.state === "publishing" ? "warn" : "neutral"}>{humanize(r.state)}</Badge>
                <span class="muted">{plural(r.hunks.total, "hunk")}{#if r.hunks.approved + r.hunks.edited}, {int(r.hunks.approved + r.hunks.edited)} approved{/if}</span>
              {/if}
              {#if r.eval}
                <Badge tone={r.eval.passed ? "ok" : "bad"} title={r.eval.gateReasons.join("; ") || "Eval gate passed"}>Eval {r.eval.passed ? "pass" : "fail"}</Badge>
              {/if}
              <span class="cost num" title="LLM cost of this run">{usd(r.costUsd)}{#if r.costIsEstimate}<span class="faint">*</span>{/if}</span>
            </span>
          </a>
        </li>
      {/each}
    </ul>
    {#if runs.data.total > items.length}
      <p class="more xsmall muted">Showing {items.length} of {int(runs.data.total)} runs.</p>
    {/if}
  {/if}
</aside>

<style>
  .queue {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    overflow-y: auto;
    background: var(--card);
    border-right: 1px solid var(--hair);
  }
  header {
    position: sticky;
    top: 0;
    z-index: 2;
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) var(--s-4) var(--s-3);
    background: var(--card);
    border-bottom: 1px solid var(--hair);
  }
  .title {
    font-family: var(--font-display);
    font-weight: 500;
    font-size: var(--t-xl);
  }
  .pad {
    padding: var(--s-4);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .item {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
    padding: var(--s-3) var(--s-4) var(--s-3) calc(var(--s-4) - 2px);
    border-left: 2px solid transparent;
    border-bottom: 1px solid var(--hair);
    color: var(--ink);
    text-decoration: none;
  }
  .item:hover {
    background: var(--wash);
  }
  .item.selected {
    background: var(--canvas);
    border-left-color: var(--ink);
  }
  .item:focus-visible {
    box-shadow: inset 0 0 0 2px var(--act);
  }
  .row1 {
    display: flex;
    justify-content: space-between;
    gap: var(--s-3);
    align-items: baseline;
  }
  .path {
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .prio {
    color: var(--graphite);
    flex: none;
  }
  .page-title {
    font-size: var(--t-xs);
    color: var(--graphite);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row3 {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-xs);
    margin-top: 2px;
  }
  .gate {
    display: inline-flex;
    gap: 5px;
    font-weight: 500;
  }
  .sep {
    color: var(--faint);
  }
  .cost {
    margin-left: auto;
    color: var(--graphite);
  }
  .more {
    padding: var(--s-3) var(--s-4);
  }
  .ok-text {
    color: var(--ok);
  }
  .bad-text {
    color: var(--bad);
  }
</style>
