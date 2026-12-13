<script lang="ts">
  import { dateTime, usd } from "$lib/format";
  import PixelStrip, { type PixelCell } from "$lib/ui/PixelStrip.svelte";
  import { modelName, namedHeadline, sampleTones, shortId, type EngineColumn } from "./aeo";
  import type { AeoData, AeoSummaryData } from "./types";

  /**
   * The one number this view exists for (DESIGN_PLAN §1, §6): how many sampled answers name the brand, drawn as a
   * field with one pixel per answer. Each row of the field is one engine, so the field reads like the matrix below it.
   */
  let {
    data,
    summary,
    columns,
    brand,
    brandDomain,
  }: { data: AeoData; summary: AeoSummaryData; columns: EngineColumn[]; brand: string; brandDomain: string | null } = $props();

  const overall = $derived(summary.overall);
  const batch = $derived(data.batches.find((b) => b.batchId === data.batchId) ?? null);
  const top = $derived(summary.topCompetitors[0] ?? null);
  const dims = $derived(data.dimensions);

  const fieldRows = $derived(
    columns.map((c) => {
      const tones = data.matrix.flatMap((row) => sampleTones(row.slots.find((s) => s.slot === c.slot)?.samples ?? []));
      const cells: PixelCell[] = tones.map((tone) => ({ tone }));
      const name = c.mixed ? "Mixed models" : modelName(c.model) ?? c.engine;
      return { slot: c.slot, name, cells, mentions: c.mentions, okRuns: c.okRuns, errorRuns: c.errorRuns };
    }),
  );
  const notNamed = $derived(Math.max(0, overall.okRuns - overall.mentions));
</script>

<section class="hero" aria-labelledby="hero-h">
  <h2 id="hero-h">{brand} in AI answers</h2>
  <p class="context">Closed-book mention check · Browsing off{#if batch} · {dateTime(batch.startedAt)}{/if}</p>
  <p class="display number" data-testid="aeo-headline">{namedHeadline(overall.mentions, overall.okRuns)}</p>

  <div class="field">
    {#each fieldRows as r (r.slot)}
      <div class="field-row">
        <span class="engine">{r.name}</span>
        <PixelStrip
          cells={r.cells}
          label={`${r.name}: ${brand} named in ${r.mentions} of ${r.okRuns} answers${r.errorRuns > 0 ? `, ${r.errorRuns} probes failed` : ""}`}
        />
        <span class="tally num">{r.mentions} of {r.okRuns}</span>
      </div>
    {/each}
    <p class="legend">
      <span class="key"><i class="sq ok" aria-hidden="true"></i>Named <span class="num">{overall.mentions}</span></span>
      <span class="key"><i class="sq idle" aria-hidden="true"></i>Not named <span class="num">{notNamed}</span></span>
      {#if overall.errorRuns > 0}
        <span class="key"><i class="sq bad" aria-hidden="true"></i>Probe failed <span class="num">{overall.errorRuns}</span></span>
      {/if}
    </p>
  </div>

  <p class="sentence">
    Matches include the brand name or domain, even in negative answers. Links are unverified.
    {#if brandDomain}The domain {brandDomain} appears in <span class="num">{overall.citedRuns}</span> answers.{/if}
    {#if top}{top.name}, the most-named competitor, is named in <span class="num">{top.runs}</span>.{/if}
  </p>

  <div class="provenance">
    <p>
      Batch <span class="mono">{shortId(data.batchId)}</span>{#if batch}, probed
        <span title={`${dateTime(batch.startedAt)} to ${dateTime(batch.finishedAt)}`}>{dateTime(batch.startedAt)}</span>{/if}.
      <span class="num">{dims.prompts}</span> questions across <span class="num">{dims.engineSlots}</span> engine slots.
      <span class="num">{overall.runs}</span> samples recorded, costing
      <span class="num">{usd(summary.cost.totalUsd)}</span>{summary.cost.costIsEstimate ? " (estimated)" : ""}.
      {#if overall.errorRuns > 0}<span class="bad-text"><span class="num">{overall.errorRuns}</span> probes failed and aren't counted.</span>{/if}
    </p>
    {#if dims.samplesPerSlot > 0}
      <p>
        {summary.prompts.filter(p => p.repeated).length} of {dims.prompts} questions have repeated answers from consistent models in each slot. A missing mention only describes these samples.
      </p>
    {/if}
  </div>
</section>

<style>
  .context { font-size: var(--t-meta); margin: var(--s-2) 0; color: var(--text-2); }
  .hero {
    display: grid;
    gap: var(--s-3);
    align-content: start;
    min-width: 0;
  }
  h2 {
    font-size: var(--t-read);
  }
  .number {
    margin-top: calc(-1 * var(--s-1));
  }
  .field {
    display: grid;
    gap: var(--s-2);
    margin-top: var(--s-1);
    justify-content: start;
  }
  .field-row {
    display: grid;
    grid-template-columns: minmax(7.5rem, auto) auto auto;
    align-items: center;
    gap: var(--s-3);
  }
  .engine {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    white-space: nowrap;
  }
  .tally {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    white-space: nowrap;
  }
  /* The hero field is the one place pixels are drawn larger than the default strip. */
  @media (min-width: 600px) {
    .field :global(.strip) {
      --px: 12px;
      --gap: 3px;
    }
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .key {
    display: inline-flex;
    align-items: center;
    gap: var(--s-1);
  }
  .sq {
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .sq.ok {
    background: var(--ok-fill);
  }
  .sq.bad {
    background: var(--bad-fill);
  }
  .sq.idle {
    box-shadow: inset 0 0 0 2px var(--line-strong);
  }
  .sentence {
    font-size: var(--t-read);
    line-height: var(--lh-read);
    max-width: var(--measure);
  }
  .provenance {
    display: grid;
    gap: var(--s-1);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  @media (max-width: 599px) {
    .field-row {
      grid-template-columns: auto auto;
      gap: var(--s-1) var(--s-3);
    }
    .engine {
      grid-column: 1 / -1;
    }
  }
</style>
