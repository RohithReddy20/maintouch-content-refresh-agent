<script lang="ts">
  import { tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { listRuns, type RunListItem } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import {
    coalesce,
    EMPTY_ORDER,
    filterCount,
    filterStates,
    parseFilter,
    queueOffset,
    RUN_PAGE_SIZE,
    QUEUE_FILTERS,
    QUEUE_GROUPS,
    reconcileQueue,
    type QueueFilter,
    type QueueGroup,
    type QueueOrder,
  } from "./logic";
  import ReviewWorkspace from "./ReviewWorkspace.svelte";
  import RunQueue from "./RunQueue.svelte";

  /**
   * Approval Inbox, the Action Hub (DESIGN_PLAN.md §7): the ranked queue and the review of the selected run.
   * Selection lives in the route (`#/inbox/<runId>?ws=…&filter=…`). Desktop (≥900px) is two columns that scroll on
   * their own and auto-selects the top run by replacing the URL, so Back never bounces into it. Narrow screens are
   * list-then-detail: no auto-select, opening a run pushes its route and hides the queue until "Back to queue".
   */
  const narrow = new MediaQuery("(max-width: 899px)");
  const filter = $derived(parseFilter(router.query.filter));
  const filterParam = (f: QueueFilter) => (f === "awaiting_approval" ? null : f);
  const selectedId = $derived(router.id);
  const term = $derived((router.query.q ?? "").trim().slice(0, 200));
  const offset = $derived(queueOffset(router.query.offset));
  const selection = $derived({ filter: filterParam(filter), q: term || null, offset: offset ? String(offset) : null });
  const pageKey = $derived(JSON.stringify([workspace.id, filter, term, offset]));

  // The fetcher records which workspace and filter it loaded, so a list from the previous filter (or, while the hash
  // has already moved to another workspace, the previous workspace) is never ranked or auto-selected from.
  // Reads happen before the first await, so the effect below tracks them.
  const runs = resource(async (signal) => {
    const f = filter;
    const ws = workspace.id!;
    const key = pageKey;
    const res = await listRuns(ws, { state: filterStates(f), q: term || undefined, limit: RUN_PAGE_SIZE, offset }, signal);
    return { ...res, filter: f, key };
  });
  $effect(() => {
    runs.load();
  });

  const counts = $derived(
    Object.fromEntries(QUEUE_FILTERS.map((f) => [f, filterCount(f, workspace.current?.runs.byState, workspace.current?.runs.total)])) as Record<
      QueueFilter,
      number | null
    >,
  );

  /* ---------------- queue order: ranked once, then frozen against live arrivals (R8) ---------------- */

  let queue = $state<QueueOrder & { key: string | null }>({ ...EMPTY_ORDER, key: null });
  /** How the next list load is merged: "own" regroups after the user's decision, "live" holds new runs back. */
  let nextMode: "live" | "own" = "live";

  $effect(() => {
    const data = runs.data;
    if (!data) return;
    untrack(() => {
      const mode = data.key !== queue.key ? "reset" : nextMode;
      nextMode = "live";
      queue = { ...reconcileQueue(queue, data.items, mode, data.filter), key: data.key };
    });
  });

  const stale = $derived(runs.data?.key !== pageKey || queue.key !== pageKey);
  const byId = $derived(new Map((runs.data?.items ?? []).map((r) => [r.id, r])));
  const groups = $derived.by((): { group: QueueGroup | null; items: RunListItem[] }[] => {
    const rows = queue.order.flatMap((id) => byId.get(id) ?? []);
    if (filter !== "awaiting_approval") return [{ group: null, items: rows }];
    return QUEUE_GROUPS.map((g) => ({ group: g, items: rows.filter((r) => queue.groups[r.id] === g) })).filter((g) => g.items.length > 0);
  });
  const displayIds = $derived(stale ? [] : groups.flatMap((g) => g.items.map((r) => r.id)));

  function showHeld() {
    const data = runs.data;
    if (!data) return;
    queue = { ...reconcileQueue(queue, data.items, "reset", data.filter), key: data.key };
  }

  // Desktop only: with no run in the route, select the top of the queue (e2e at 1280×720 relies on it).
  $effect(() => {
    if (narrow.current || selectedId || stale || runs.loading || runs.error) return;
    const first = displayIds[0];
    if (first) router.replace(router.href("inbox", first, { ...router.query, filter: filterParam(filter) }));
  });

  function setFilter(f: QueueFilter) {
    if (f === filter) return;
    router.go("inbox", null, { filter: filterParam(f), q: term || null });
  }

  function find(q: string, start = 0) {
    router.go("inbox", null, { filter: filterParam(filter), q: q.trim() || null, offset: start ? String(start) : null });
  }

  // Live: new runs, state moves, reviews and publications change rows; the order holds (see reconcileQueue).
  const refreshList = coalesce(() => runs.load(), 200);
  $effect(() => live.subscribe(["run.created", "run.state", "hunk.reviewed", "brand.changed", "rule.decided", "publication", "rollback"], () => refreshList()));
  $effect(() => () => refreshList.cancel());

  function changed() {
    nextMode = "own";
    refreshList.cancel();
    runs.load();
  }

  /* ---------------- scroll and focus between list and detail ---------------- */

  let rootEl = $state<HTMLElement | null>(null);
  let paneEl = $state<HTMLElement | null>(null);
  /** Set when the run was opened from the keyboard (or on a phone), so focus moves into the review once it loads. */
  let focusReview = $state(false);
  let savedScroll = 0;
  let prevId: string | null = untrack(() => router.id);
  $effect(() => {
    void pageKey;
    if (!rootEl) return;
    const scroll = narrow.current ? rootEl.closest("main") : rootEl.querySelector(".queue-col");
    if (scroll) scroll.scrollTop = 0;
  });

  const rowEl = (id: string) => rootEl?.querySelector<HTMLElement>(`[data-testid="run-item"][data-run-id="${CSS.escape(id)}"]`) ?? null;

  function focusRow(id: string) {
    const el = rowEl(id);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest", behavior: "auto" });
  }

  function opened() {
    if (!narrow.current) return;
    savedScroll = rootEl?.closest("main")?.scrollTop ?? 0;
    focusReview = true;
  }

  $effect(() => {
    const id = selectedId;
    const isNarrow = narrow.current;
    untrack(() => {
      const before = prevId;
      prevId = id;
      if (!isNarrow) {
        if (paneEl && id !== before) paneEl.scrollTop = 0;
        return;
      }
      const main = rootEl?.closest("main");
      if (!main) return;
      if (id && id !== before) main.scrollTop = 0;
      else if (!id && before) {
        // Back to queue: the list comes back where it was, focus on the run just closed.
        tick().then(() => {
          main.scrollTop = savedScroll;
          const el = rowEl(before);
          el?.focus({ preventScroll: true });
        });
      }
    });
  });

  /* ---------------- keyboard: j / k and arrows move, Enter opens (premium #6, R1: no motion) ---------------- */

  function isTyping(t: EventTarget | null): boolean {
    const el = t as HTMLElement | null;
    return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
  }

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTyping(e.target)) return;
    if (document.querySelector("dialog[open]")) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    const inQueue = !!target?.closest("[data-queue]");
    const row = target?.closest<HTMLElement>('[data-testid="run-item"]') ?? null;

    if (e.key === "Enter" && row) {
      const id = row.dataset.runId;
      if (!id) return;
      if (!narrow.current && id === selectedId) {
        e.preventDefault();
        focusReview = true;
      } else {
        // The link navigates on its own; the review takes focus once it loads.
        focusReview = true;
        if (narrow.current) savedScroll = rootEl?.closest("main")?.scrollTop ?? 0;
      }
      return;
    }

    const dir = e.key === "j" || (e.key === "ArrowDown" && inQueue) ? 1 : e.key === "k" || (e.key === "ArrowUp" && inQueue) ? -1 : 0;
    if (!dir || displayIds.length === 0) return;

    if (narrow.current) {
      if (selectedId) return;
      const current = row?.dataset.runId ? displayIds.indexOf(row.dataset.runId) : -1;
      const next = current === -1 ? (dir > 0 ? 0 : displayIds.length - 1) : current + dir;
      if (next < 0 || next >= displayIds.length) return;
      e.preventDefault();
      focusRow(displayIds[next]!);
      return;
    }

    const current = selectedId ? displayIds.indexOf(selectedId) : -1;
    const next = current === -1 ? (dir > 0 ? 0 : displayIds.length - 1) : current + dir;
    if (next < 0 || next >= displayIds.length) return;
    e.preventDefault();
    const id = displayIds[next]!;
    if (router.replace(router.href("inbox", id, selection))) tick().then(() => focusRow(id));
  }
</script>

<svelte:window onkeydown={onKey} />

<section
  class="inbox"
  class:narrow={narrow.current}
  class:detail={narrow.current && !!selectedId}
  data-testid={runs.pending ? undefined : "view-inbox"}
  bind:this={rootEl}
>
  {#if !(narrow.current && selectedId)}
    <div class="queue-col">
      <RunQueue
        {runs}
        {groups}
        {filter}
        {counts}
        {selectedId}
        {term}
        {offset}
        {selection}
        onfind={find}
        {stale}
        held={stale ? 0 : queue.held.length}
        narrow={narrow.current}
        onfilter={setFilter}
        onshowheld={showHeld}
        onopen={opened}
      />
    </div>
  {/if}
  {#if selectedId}
    <div class="pane" bind:this={paneEl}>
      {#key selectedId}
        <ReviewWorkspace
          runId={selectedId}
          listed={!stale && byId.has(selectedId)}
          narrow={narrow.current}
          backHref={narrow.current ? router.href("inbox", null, selection) : null}
          focusOnLoad={focusReview}
          onfocused={() => (focusReview = false)}
          onchanged={changed}
        />
      {/key}
    </div>
  {:else if !narrow.current}
    <div class="pane" bind:this={paneEl}>
      {#if !stale && displayIds.length === 0}
        {#if term || offset}
          <EmptyState title="No runs in this view">Change the search or return to the newest results.</EmptyState>
        {:else if counts.all === 0 || filter === "awaiting_approval"}
          <div class="waiting">
            <h2 class="display">Which page needs a second look?</h2>
            <p>Choose an article to check for outdated information. Review each proposed edit against its sources before you publish.</p>
            <button class="choose" onclick={() => router.setQuery({ draft: "pick" })}>Choose a page →</button>
            <a href={router.href("aeo", null, { section: "priorities" })}>See ranked pages</a>
          </div>
        {:else}
          <EmptyState title="No runs in this view">Choose another filter to find a draft.</EmptyState>
        {/if}
      {/if}
    </div>
  {/if}
</section>

<style>
  .inbox {
    display: grid;
    grid-template-columns: var(--queue-w) minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }
  .queue-col {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    border-right: 1px solid var(--line);
    background: var(--surface);
  }
  .pane {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  /* Narrow: one column in the page's own scroll; the queue gives way to the open run. */
  .inbox.narrow {
    display: block;
    height: auto;
  }
  .narrow .queue-col {
    overflow: visible;
    border-right: 0;
  }
  .narrow .pane {
    overflow: visible;
  }
  .waiting { display: grid; max-width: 470px; gap: 16px; padding: 24px; margin: 12vh auto; justify-items: start; }
  .waiting p { font-size: var(--t-read); line-height: var(--lh-read); color: var(--text-2); }
  .choose { background: var(--signal); border: none; box-shadow: var(--keycap); border-radius: 7px; min-height: 42px; padding-inline: 18px; font-weight: 600; }
  .pane { scroll-padding-block: 84px 28px; }
</style>
