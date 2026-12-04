<script lang="ts">
  import { TERMINAL_RUN_STATES } from "@maintouch/shared";
  import { getAeo, getBrand, getGscStatus, getPriorities } from "$lib/api";
  import { dateTime, int, relTime, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import AeoMatrix from "./AeoMatrix.svelte";
  import { mentionHeadline, shortId } from "./aeo";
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
  const batch = $derived(aeo.data?.batches.find((b) => b.batchId === aeo.data?.batchId) ?? null);
  const latestBatchId = $derived(aeo.data?.batches[0]?.batchId ?? null);
  const topCompetitor = $derived(summary?.topCompetitors[0] ?? null);

  const maxStaleness = $derived(priorities.data ? Math.max(0, ...priorities.data.ranked.map((r) => r.breakdown.staleness)) : null);
</script>

{#if aeo.pending}
  <div class="view"><Loading label="Loading AEO visibility" /></div>
{:else}
  <section class="view" data-testid="view-aeo">
    <header class="head">
      <h1 class="display">AEO visibility and priorities</h1>
      <p class="muted">What answer engines say when buyers ask, and which pages to refresh next.</p>
    </header>

    {#if aeo.error && !aeo.data}
      <ErrorNotice error={aeo.error} retry={aeo.load} />
      {#if batchParam}
        <p><Button size="sm" onclick={() => router.setQuery({ batch: null })}>Show the latest batch</Button></p>
      {/if}
    {:else if aeo.data && (!aeo.data.batchId || !summary)}
      <div class="block">
        <EmptyState title="No answer-engine probes yet">Run <code>pnpm m1:run</code> to probe answer engines.</EmptyState>
      </div>
    {:else if aeo.data && summary}
      <div class="aeo-grid">
        <div class="aeo-main">
          <div class="truth">
            <p class="display headline" data-testid="aeo-headline">
              {mentionHeadline(brand, summary.overall.mentions, summary.overall.okRuns)}
            </p>
            <p class="lede">
              {#if brandDomain}Its domain, <code>{brandDomain}</code>, is cited in <span class="num">{summary.overall.citedRuns}</span>.{/if}
              {#if topCompetitor}
                {topCompetitor.name}, the most-named vendor, appears in <span class="num">{topCompetitor.runs}</span>.
              {/if}
            </p>
            <p class="meta small muted">
              <span>Batch <span class="num">{shortId(aeo.data.batchId)}</span></span>
              {#if batch}<span title={`${dateTime(batch.startedAt)} to ${dateTime(batch.finishedAt)}`}>{dateTime(batch.startedAt)}</span>{/if}
              <span>
                <span class="num">{aeo.data.dimensions.prompts}</span> prompts × <span class="num">{aeo.data.dimensions.engineSlots}</span> engines ×
                <span class="num">{aeo.data.dimensions.samplesPerSlot}</span> samples = <span class="num">{summary.overall.runs}</span> probes
              </span>
              {#if summary.overall.errorRuns > 0}<span class="bad-text"><span class="num">{summary.overall.errorRuns}</span> errored</span>{/if}
              <span><span class="num">{usd(summary.cost.totalUsd)}</span>{#if summary.cost.costIsEstimate}&nbsp;est.{/if}</span>
            </p>
            {#if aeo.data.dimensions.samplesPerSlot > 0}
              <p class="xsmall muted">
                With <span class="num">{aeo.data.dimensions.samplesPerSlot}</span> samples per cell, a zero means absent from these answers;
                it isn't a precise rate.
              </p>
            {/if}
            {#if aeo.data.batches.length > 1}
              <label class="batch small">
                Probe batch
                <select
                  value={aeo.data.batchId}
                  onchange={(e) => router.setQuery({ batch: e.currentTarget.value === latestBatchId ? null : e.currentTarget.value })}
                >
                  {#each aeo.data.batches as b (b.batchId)}
                    <option value={b.batchId}>{shortId(b.batchId)}, {dateTime(b.startedAt)} ({b.ok}/{b.probes} ok)</option>
                  {/each}
                </select>
              </label>
            {/if}
            {#if aeo.error}<ErrorNotice error={aeo.error} retry={aeo.load} />{/if}
          </div>

          <AeoMatrix rows={aeo.data.matrix} {summary} {brand} />
        </div>

        <aside class="aeo-side">
          <CompetitorPanel {summary} {brand} {brandDomain} />
        </aside>
      </div>
    {/if}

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

    <section class="block priorities" aria-labelledby="prio-h">
      <header class="block-head">
        <div>
          <h2 id="prio-h">Refresh priorities</h2>
          {#if priorities.data}
            {@const p = priorities.data}
            <p class="small muted">
              Dry run, nothing is queued. Ranked with <strong>{p.gscModeLabel}</strong> search data and AEO batch
              <span class="num">{shortId(p.aeoBatchId)}</span>; the top <span class="num">{p.limit}</span> eligible pages are selected,
              the weekly schedule's batch size.
            </p>
            <p class="xsmall muted meta">
              <span>Computed {relTime(p.generatedAt)}{p.cached ? " (cached)" : ""}</span>
              <span><span class="num">{p.aeoPromptsUsed}</span> buyer prompts</span>
              <span>Cooldown <span class="num">{p.cooldownDays}</span> days</span>
              <span><span class="num">{p.clusters.length}</span> topic clusters</span>
              {#if priorities.loading}<span role="status">Updating…</span>{/if}
            </p>
          {/if}
        </div>
      </header>

      {#if priorities.error && !priorities.data}
        <ErrorNotice error={priorities.error} retry={priorities.load} />
      {:else if !priorities.data}
        <Loading label="Ranking pages" />
      {:else if priorities.data.ranked.length === 0}
        <EmptyState title="No blog pages to rank">
          Crawl the site from Runs and reliability, or run <code>pnpm m1:run</code>, then come back.
        </EmptyState>
      {:else}
        {@const p = priorities.data}
        <div class="notes">
          {#if p.gscMode === "fixture_replay"}
            <p class="note warn small">
              Decay, striking distance and the traffic trend come from Fixture Replay rows: recorded, not this site's live traffic. Treat
              them as illustrative until Search Console is connected.
            </p>
          {/if}
          {#if maxStaleness !== null && maxStaleness <= 0.05}
            <p class="note small">
              Staleness is at most <span class="num">{maxStaleness.toFixed(2)}</span> on every ranked page, so it doesn't separate pages
              here.
            </p>
          {/if}
          {#each p.warnings as w (w)}
            <p class="note warn small">{w}</p>
          {/each}
          {#if priorities.error}<ErrorNotice error={priorities.error} retry={priorities.load} />{/if}
        </div>
        <PriorityTable {ws} data={p} />
      {/if}
    </section>
  </section>
{/if}

<style>
  .view {
    padding: var(--s-6) var(--s-6) var(--s-8);
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-6);
    max-width: 1440px;
  }
  .head {
    display: grid;
    gap: var(--s-1);
  }
  .aeo-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 300px;
    gap: var(--s-6);
    align-items: start;
  }
  @media (max-width: 1100px) {
    .aeo-grid {
      grid-template-columns: 1fr;
    }
  }
  .aeo-main {
    display: grid;
    gap: var(--s-5);
    min-width: 0;
  }
  .aeo-side {
    padding-left: var(--s-6);
    border-left: 1px solid var(--hair);
  }
  @media (max-width: 1100px) {
    .aeo-side {
      padding-left: 0;
      border-left: 0;
      padding-top: var(--s-5);
      border-top: 1px solid var(--hair);
    }
  }
  .truth {
    display: grid;
    gap: var(--s-2);
  }
  .headline {
    font-size: 2.25rem;
    line-height: 1.15;
    color: var(--ink);
    text-wrap: balance;
  }
  .lede {
    font-size: var(--t-lg);
    color: var(--ink);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
  }
  .bad-text {
    color: var(--bad);
  }
  .batch {
    display: inline-flex;
    gap: var(--s-2);
    align-items: center;
  }
  .block {
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-md);
    padding: var(--s-5);
  }
  .block-head {
    display: flex;
    justify-content: space-between;
    gap: var(--s-4);
    margin-bottom: var(--s-4);
  }
  .block-head > div {
    display: grid;
    gap: var(--s-1);
  }
  .notes {
    display: grid;
    gap: var(--s-2);
    margin-bottom: var(--s-4);
  }
  .notes:empty {
    display: none;
  }
  .note {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--hair-strong);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
  .note.warn {
    border-left-color: var(--warn);
    background: var(--warn-tint);
  }
</style>
