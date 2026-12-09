<script lang="ts">
  import { TERMINAL_RUN_STATES } from "@maintouch/shared";
  import { getAeo, getBrand, getGscStatus, getPriorities } from "$lib/api";
  import { dateTime, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PageHeader from "$lib/ui/PageHeader.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import AeoHero from "./AeoHero.svelte";
  import AeoMatrix from "./AeoMatrix.svelte";
  import { engineColumns, samplesBySlot, shortId, slotOrder } from "./aeo";
  import CompetitorPanel from "./CompetitorPanel.svelte";
  import GscSourceControl from "./GscSourceControl.svelte";
  import PriorityTable from "./PriorityTable.svelte";

  const GSC_SYNC_QUEUE = "gsc-sync";

  const ws = $derived(workspace.id ?? "");
  // The active brand profile's name and domain are what the probes match as a mention or citation.
  const brandProfile = resource((signal) => getBrand(ws, signal));
  $effect(() => {
    brandProfile.load();
  });
  const brand = $derived(brandProfile.data?.profile.profile.brandName || workspace.current?.name || "This site");
  const brandDomain = $derived.by(() => {
    if (brandProfile.data?.profile.profile.domain) return brandProfile.data.profile.profile.domain;
    try {
      return workspace.current ? new URL(workspace.current.siteUrl).host.replace(/^www\./, "") : null;
    } catch {
      return null;
    }
  });
  const batchParam = $derived(router.query.batch || undefined);
  // Same cap the weekly schedule passes to the prioritizer, so "selected" is what the next batch would refresh.
  const limit = $derived(Math.min(50, Math.max(1, workspace.current?.schedule.maxRuns ?? 5)));

  const aeo = resource((signal) => getAeo(ws, { batchId: batchParam }, signal));
  const priorities = resource((signal) => getPriorities(ws, { limit }, signal));
  const gsc = resource((signal) => getGscStatus(ws, signal));
  $effect(() => {
    aeo.load();
  });
  $effect(() => {
    priorities.load();
  });
  $effect(() => {
    gsc.load();
  });

  $effect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const prioritiesSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => priorities.load(), 600);
    };
    // Guards change when a run starts or ends, a page publishes or rolls back, a crawl lands or the brand profile changes.
    const offRuns = live.subscribe(["run.created", "run.state", "publication", "rollback", "crawl", "rule.decided"], (e) => {
      if (e?.type === "run.state" && !TERMINAL_RUN_STATES.includes(e.to)) return;
      if (e?.type === "crawl" && e.status === "started") return;
      prioritiesSoon();
    });
    const offGsc = live.subscribe(["job", "health"], (e) => {
      if (!e) {
        gsc.load();
        aeo.load();
        return;
      }
      if (e.type === "health") gsc.load();
      if (e.type === "job" && e.queue === GSC_SYNC_QUEUE) {
        gsc.load();
        if (e.status === "completed") prioritiesSoon();
      }
    });
    return () => {
      offRuns();
      offGsc();
      clearTimeout(timer);
    };
  });

  function onModeChanged() {
    gsc.load();
    priorities.load();
    void workspace.reload();
  }

  const summary = $derived(aeo.data?.summary ?? null);
  const latestBatchId = $derived(aeo.data?.batches[0]?.batchId ?? null);
  const columns = $derived(
    aeo.data && summary ? engineColumns(slotOrder(aeo.data.matrix), summary.engineSlots, samplesBySlot(aeo.data.matrix)) : [],
  );
  const sourceWords = (mode: string) => (mode === "live_oauth" ? "live Search Console" : "fixture replay");

  const maxStaleness = $derived(priorities.data ? Math.max(0, ...priorities.data.ranked.map((r) => r.breakdown.staleness)) : null);
</script>

{#snippet batchPicker()}
  {#if aeo.data}
    <label class="batch">
      <span>Probe batch</span>
      <select
        value={aeo.data.batchId}
        onchange={(e) => router.setQuery({ batch: e.currentTarget.value === latestBatchId ? null : e.currentTarget.value })}
      >
        {#each aeo.data.batches as b (b.batchId)}
          <option value={b.batchId}>{shortId(b.batchId)}, {dateTime(b.startedAt)}, {b.ok} of {b.probes} answered</option>
        {/each}
      </select>
    </label>
  {/if}
{/snippet}

{#if aeo.pending}
  <div class="view"><Loading label="Loading AEO visibility" /></div>
{:else}
  <section class="view" data-testid="view-aeo">
    <PageHeader
      title="AEO & priorities"
      lede="How often answer engines name {brand} when buyers ask, who they name instead, and which pages to refresh next."
      actions={aeo.data && aeo.data.batches.length > 1 ? batchPicker : undefined}
    />

    {#if aeo.error && !aeo.data}
      <div class="stack">
        <ErrorNotice error={aeo.error} retry={aeo.load} />
        {#if batchParam}
          <p><Button size="sm" onclick={() => router.setQuery({ batch: null })}>Show the latest batch</Button></p>
        {/if}
      </div>
    {:else if aeo.data && (!aeo.data.batchId || !summary)}
      <EmptyState title="No answer-engine probes yet">Run <code>pnpm m1:run</code> to probe answer engines, then come back.</EmptyState>
    {:else if aeo.data && summary}
      <div class="aeo">
        <div class="hero-area">
          <AeoHero data={aeo.data} {summary} {columns} {brand} {brandDomain} />
          {#if aeo.error}<ErrorNotice error={aeo.error} retry={aeo.load} />{/if}
        </div>

        <aside class="side">
          <CompetitorPanel {summary} {brand} {brandDomain} />
        </aside>

        <section class="matrix-area" aria-labelledby="matrix-h">
          <header class="sec-head">
            <h2 id="matrix-h">Buyer prompts by engine</h2>
            <p class="sec-lede">
              Each square is one sampled answer: filled when it names {brand}, hollow when it doesn't. Open a cell to read the
              answers behind it.
            </p>
          </header>
          <AeoMatrix rows={aeo.data.matrix} {columns} totals={summary} {brand} {brandDomain} />
        </section>
      </div>
    {/if}

    <section class="priorities" aria-labelledby="prio-h">
      <header class="sec-head">
        <h2 id="prio-h">Refresh priorities</h2>
        {#if priorities.data}
          {@const p = priorities.data}
          <p class="sec-lede">
            A dry run: nothing is queued. Pages are ranked by what a refresh could win back, and the top
            <span class="num">{p.limit}</span> eligible pages are what the weekly schedule would refresh next.
          </p>
          <p class="sec-meta">
            Ranked {relTime(p.generatedAt)}{p.cached ? " from cache" : ""} with {sourceWords(p.gscMode)} search data and AEO batch
            <span class="mono">{shortId(p.aeoBatchId)}</span> across <span class="num">{p.aeoPromptsUsed}</span> buyer prompts.
            A refreshed page cools down for <span class="num">{p.cooldownDays}</span> days.
            {#if priorities.loading}<span role="status">Updating…</span>{/if}
          </p>
        {/if}
      </header>

      <div class="gsc">
        {#if gsc.data}
          <GscSourceControl {ws} status={gsc.data} onmodechanged={onModeChanged} />
          {#if gsc.error}<ErrorNotice error={gsc.error} retry={gsc.load} />{/if}
        {:else if gsc.error}
          <ErrorNotice error={gsc.error} retry={gsc.load} />
        {:else}
          <Loading label="Loading Search Console status" lines={2} />
        {/if}
      </div>

      {#if priorities.error && !priorities.data}
        <ErrorNotice error={priorities.error} retry={priorities.load} />
      {:else if !priorities.data}
        <Loading label="Ranking pages" />
      {:else if priorities.data.ranked.length === 0}
        <EmptyState title="No blog pages to rank">
          Start a crawl from Runs and reliability, or run <code>pnpm m1:run</code>, then come back.
        </EmptyState>
      {:else}
        {@const p = priorities.data}
        {#if (maxStaleness !== null && maxStaleness <= 0.05) || p.warnings.length > 0 || priorities.error}
          <div class="notes">
            {#each p.warnings as w (w)}
              <p class="note"><i class="sq review" aria-hidden="true"></i>{w}</p>
            {/each}
            {#if maxStaleness !== null && maxStaleness <= 0.05}
              <p class="note quiet">
                Staleness is at most <span class="num">{maxStaleness.toFixed(2)}</span> of 1 on every ranked page, so it doesn't
                separate pages here.
              </p>
            {/if}
            {#if priorities.error}<ErrorNotice error={priorities.error} retry={priorities.load} />{/if}
          </div>
        {/if}
        <PriorityTable {ws} data={p} {brand} />
      {/if}
    </section>
  </section>
{/if}

<style>
  .view {
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-7);
    max-width: 90rem;
    padding: var(--s-7) var(--s-7) var(--s-8);
  }
  @media (max-width: 1279px) {
    .view {
      padding: var(--s-6) var(--s-6) var(--s-8);
    }
  }
  @media (max-width: 899px) {
    .view {
      gap: var(--s-6);
      padding: var(--s-5) var(--s-4) var(--s-7);
    }
  }
  .stack {
    display: grid;
    gap: var(--s-3);
  }
  .batch {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .aeo {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 18rem;
    grid-template-areas:
      "hero side"
      "matrix side";
    gap: var(--s-7);
    align-items: start;
  }
  .hero-area {
    grid-area: hero;
    display: grid;
    gap: var(--s-4);
    min-width: 0;
  }
  .side {
    grid-area: side;
    min-width: 0;
    padding-left: var(--s-6);
    border-left: 1px solid var(--line);
  }
  .matrix-area {
    grid-area: matrix;
    display: grid;
    gap: var(--s-4);
    min-width: 0;
    padding-top: var(--s-6);
    border-top: 1px solid var(--line);
  }
  @media (max-width: 1279px) {
    .aeo {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas:
        "hero"
        "side"
        "matrix";
      gap: var(--s-6);
    }
    .side {
      padding: var(--s-6) 0 0;
      border-left: 0;
      border-top: 1px solid var(--line);
    }
  }
  .sec-head {
    display: grid;
    gap: var(--s-1);
  }
  .sec-lede {
    color: var(--text-2);
    max-width: var(--measure);
  }
  .sec-meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .priorities {
    display: grid;
    gap: var(--s-5);
    min-width: 0;
    padding-top: var(--s-6);
    border-top: 1px solid var(--line);
  }
  .notes {
    display: grid;
    gap: var(--s-2);
  }
  .note {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    max-width: var(--measure);
  }
  .note.quiet {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .sq {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .sq.review {
    box-shadow: inset 0 0 0 2px var(--review-ring);
  }
</style>
