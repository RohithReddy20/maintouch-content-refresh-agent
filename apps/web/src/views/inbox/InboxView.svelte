<script lang="ts">
  import { listRuns } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { coalesce, filterCount, filterStates, parseFilter, QUEUE_FILTERS, type QueueFilter } from "./logic";
  import ReviewWorkspace from "./ReviewWorkspace.svelte";
  import RunQueue from "./RunQueue.svelte";

  /**
   * Approval Inbox: run queue (left, scrolls on its own) and the review workspace for the selected run (right).
   * Selection lives in the route (`#/inbox/<runId>?ws=…&filter=…`); with no id, the first queued run is selected by
   * replacing the URL (no extra history entry, so Back never bounces into the auto-select).
   */
  const filter = $derived(parseFilter(router.query.filter));
  const runs = resource((signal) => listRuns(workspace.id!, { state: filterStates(filter) }, signal));
  $effect(() => {
    runs.load();
  });

  const counts = $derived(
    Object.fromEntries(
      QUEUE_FILTERS.map((f) => [f, filterCount(f, workspace.current?.runs.byState, workspace.current?.runs.total)]),
    ) as Record<QueueFilter, number | null>,
  );

  const filterParam = (f: QueueFilter) => (f === "awaiting_approval" ? null : f);
  const selectedId = $derived(router.id);

  $effect(() => {
    if (router.id || runs.loading || !runs.data) return;
    const first = runs.data.items[0];
    if (first) window.location.replace(router.href("inbox", first.id, { filter: filterParam(filter) }));
  });

  function setFilter(f: QueueFilter) {
    router.go("inbox", null, { filter: filterParam(f) });
  }

  // Live: new runs, state moves, reviews and publications change the queue (badges, counts, membership).
  const refreshList = coalesce(() => runs.load(), 200);
  $effect(() => live.subscribe(["run.created", "run.state", "hunk.reviewed", "publication", "rollback"], () => refreshList()));
  $effect(() => () => refreshList.cancel());
</script>

<section class="inbox" data-testid={runs.pending ? undefined : "view-inbox"}>
  <RunQueue {runs} {filter} {counts} {selectedId} onfilter={setFilter} />
  <div class="pane">
    {#if selectedId}
      {#key selectedId}
        <ReviewWorkspace runId={selectedId} onchanged={() => runs.load()} />
      {/key}
    {:else if runs.data && runs.data.items.length === 0}
      <EmptyState title="Nothing to review">
        Pick another filter, or start a refresh from <a href={router.href("runs")}>Runs & reliability</a>.
      </EmptyState>
    {/if}
  </div>
</section>

<style>
  .inbox {
    display: grid;
    grid-template-columns: 360px minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }
  .pane {
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
  }
</style>
