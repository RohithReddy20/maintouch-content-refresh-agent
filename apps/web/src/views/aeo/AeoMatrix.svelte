<script lang="ts">
  import { humanize } from "$lib/format";
  import AeoCell from "./AeoCell.svelte";
  import { engineColumns, samplesBySlot, slotOrder } from "./aeo";
  import SampleList from "./SampleList.svelte";
  import type { AeoSummaryData, MatrixRow } from "./types";

  let { rows, summary, brand }: { rows: MatrixRow[]; summary: AeoSummaryData; brand: string } = $props();

  const uid = $props.id();
  const columns = $derived(engineColumns(slotOrder(rows), summary.engineSlots, samplesBySlot(rows)));
  let open = $state<Record<string, boolean>>({});

  const key = (promptId: string, slot: string) => `${promptId}:${slot}`;
  const regionId = (i: number, slot: string) => `${uid}-r${i}-${slot}`;
  const columnLabel = (c: (typeof columns)[number]) => c.model ?? c.engine;
  const toggle = (k: string) => {
    open = { ...open, [k]: !open[k] };
  };
</script>

<div class="wrap">
  <table class="matrix" data-testid="aeo-matrix">
    <caption class="visually-hidden">
      Brand mentions per buyer prompt and answer engine. Each cell shows how many sampled answers named {brand}, how many cited
      its domain, and the number of samples. Activate a cell to read the answers.
    </caption>
    <thead>
      <tr>
        <th scope="col" class="prompt-col">Buyer prompt</th>
        {#each columns as c (c.slot)}
          <th scope="col" class="engine-col">
            <span class="model">{columnLabel(c)}</span>
            {#if c.family}<span class="family">{c.family}</span>{/if}
            <code class="engine" title="Exact engine string reported by the probe">{c.engine}</code>
            <span class="tally xsmall muted">
              named in <span class="num">{c.mentions}</span> of <span class="num">{c.okRuns}</span>
              {#if c.errorRuns > 0}· <span class="num">{c.errorRuns}</span> errored{/if}
            </span>
            {#if c.otherEngines.length > 0}
              <span class="fallback xsmall muted">
                <span class="num">{c.fallbackRuns}</span> answered by <code>{c.otherEngines.join(", ")}</code>
              </span>
            {/if}
          </th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each rows as row, i (row.promptId)}
        <tr class="prompt-row">
          <th scope="row" class="prompt">
            <div class="pwrap">
              <span class="idx num" aria-hidden="true">{i + 1}</span>
              <span class="ptext">
                <span class="q">{row.text}</span>
                <span class="tags xsmall muted">{humanize(row.intent)} · {row.topic} · <span class="num">{row.label}</span> named</span>
              </span>
            </div>
          </th>
          {#each columns as c (c.slot)}
            {@const cell = row.slots.find((s) => s.slot === c.slot)}
            <td class="cell-td">
              {#if cell}
                <AeoCell
                  {cell}
                  engineLabel={columnLabel(c)}
                  promptIndex={i + 1}
                  expanded={!!open[key(row.promptId, c.slot)]}
                  controls={regionId(i, c.slot)}
                  ontoggle={() => toggle(key(row.promptId, c.slot))}
                />
              {:else}
                <span class="faint">Not probed</span>
              {/if}
            </td>
          {/each}
        </tr>
        {#each columns as c (c.slot)}
          {@const cell = row.slots.find((s) => s.slot === c.slot)}
          {#if cell && open[key(row.promptId, c.slot)]}
            <tr class="detail-row">
              <td colspan={columns.length + 1}>
                <p class="detail-title small">
                  <span class="muted">Prompt <span class="num">{i + 1}</span> answered by</span>
                  <strong>{columnLabel(c)}</strong>
                </p>
                <SampleList id={regionId(i, c.slot)} {cell} {brand} label={`Answers from ${columnLabel(c)} to prompt ${i + 1}`} />
              </td>
            </tr>
          {/if}
        {/each}
      {/each}
    </tbody>
  </table>
</div>

<style>
  .wrap {
    overflow-x: auto;
  }
  .matrix {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--t-sm);
  }
  thead th {
    text-align: left;
    font-weight: 500;
    vertical-align: bottom;
    padding: 0 var(--s-2) var(--s-2);
    border-bottom: 1px solid var(--hair-strong);
  }
  .prompt-col {
    color: var(--graphite);
    padding-left: 0;
  }
  .engine-col {
    width: 26%;
    min-width: 180px;
    vertical-align: top;
  }
  .engine-col > * {
    display: block;
  }
  .model {
    font-family: var(--font-mono);
    font-size: var(--t-md);
    font-weight: 600;
    color: var(--ink);
  }
  .family {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .engine {
    font-size: var(--t-xs);
    color: var(--faint);
    overflow-wrap: anywhere;
    margin-top: 2px;
  }
  .tally {
    margin-top: var(--s-1);
  }
  .fallback code {
    overflow-wrap: anywhere;
  }
  tbody th,
  tbody td {
    border-bottom: 1px solid var(--hair);
    padding: var(--s-2);
    vertical-align: top;
  }
  .prompt {
    text-align: left;
    font-weight: 400;
    padding-left: 0;
  }
  .pwrap {
    display: flex;
    gap: var(--s-3);
  }
  .idx {
    flex: none;
    width: 1.5em;
    color: var(--faint);
    padding-top: 1px;
  }
  .ptext {
    display: grid;
    gap: 2px;
  }
  .q {
    color: var(--ink);
    line-height: var(--lh-ui);
  }
  .detail-row td {
    background: var(--canvas);
    padding: var(--s-2) var(--s-3) var(--s-3);
  }
  .detail-title {
    display: flex;
    gap: var(--s-1);
    align-items: baseline;
  }
  .detail-title strong {
    font-family: var(--font-mono);
    font-weight: 600;
  }
</style>
