<script lang="ts">
  import { duration, humanize, int, usd } from "$lib/format";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import AeoCell from "./AeoCell.svelte";
  import { modelName, providerName, type EngineColumn } from "./aeo";
  import SampleList from "./SampleList.svelte";
  import type { AeoSummaryData, MatrixRow } from "./types";

  let {
    rows,
    columns,
    totals,
    brand,
    brandDomain,
  }: { rows: MatrixRow[]; columns: EngineColumn[]; totals: AeoSummaryData; brand: string; brandDomain: string | null } = $props();

  const uid = $props.id();
  let open = $state<Record<string, boolean>>({});

  const key = (promptId: string, slot: string) => `${promptId}:${slot}`;
  const regionId = (i: number, slot: string) => `${uid}-r${i}-${slot}`;
  const nameOf = (c: EngineColumn) => c.mixed ? "Mixed models" : modelName(c.model) ?? c.engine;
  const toggle = (k: string) => {
    open = { ...open, [k]: !open[k] };
  };
  const rowHasOpen = (promptId: string) => columns.some((c) => open[key(promptId, c.slot)]);
</script>

<table class="matrix" data-testid="aeo-matrix">
  <caption class="visually-hidden">
    Whether answer engines name {brand} for each audience question. Each cell holds one square per sampled answer, filled when the
    answer names {brand} and hollow when it doesn't, with the count of answers containing its domain. Activate a cell to read the
    answers.
  </caption>
  <thead>
    <tr>
      <th scope="col" class="prompt-col">Audience question</th>
      {#each columns as c (c.slot)}
        <th scope="col" class="engine-col" title={`Engine id: ${c.engine}`}>
          <span class="model">{nameOf(c)}</span>
          {#if c.family && !c.mixed}<span class="provider">{providerName(c.family)}</span>{/if}
        </th>
      {/each}
    </tr>
  </thead>
  <tbody>
    {#each rows as row, i (row.promptId)}
      <tr class="prompt-row" class:has-open={rowHasOpen(row.promptId)}>
        <th scope="row" class="prompt">
          <div class="pwrap">
            <span class="idx num" aria-hidden="true">{i + 1}</span>
            <span class="ptext">
              <span class="q" title={row.text}>{row.text}</span>
              <span class="intent">{humanize(row.intent)}</span>
            </span>
          </div>
        </th>
        {#each columns as c (c.slot)}
          {@const cell = row.slots.find((s) => s.slot === c.slot)}
          <td class="cell-td">
            <span class="m-engine" aria-hidden="true">{nameOf(c)}</span>
            {#if cell}
              <AeoCell
                {cell}
                engineLabel={nameOf(c)}
                promptIndex={i + 1}
                expanded={!!open[key(row.promptId, c.slot)]}
                controls={regionId(i, c.slot)}
                ontoggle={() => toggle(key(row.promptId, c.slot))}
              />
            {:else}
              <span class="not-probed">Not probed</span>
            {/if}
          </td>
        {/each}
      </tr>
      {#each columns as c (c.slot)}
        {@const cell = row.slots.find((s) => s.slot === c.slot)}
        {#if cell && open[key(row.promptId, c.slot)]}
          <tr class="detail-row">
            <td colspan={columns.length + 1}>
              <SampleList
                id={regionId(i, c.slot)}
                {cell}
                {brand}
                {brandDomain}
                primaryEngine={c.engine}
                heading={`Prompt ${i + 1}, answered by ${nameOf(c)}`}
                onclose={() => toggle(key(row.promptId, c.slot))}
              />
            </td>
          </tr>
        {/if}
      {/each}
    {/each}
  </tbody>
</table>

<Disclosure title="Probe details">
  {#snippet summary()}
    <span class="num">{int(totals.overall.runs)}</span> probes from <span class="num">{columns.length}</span> engines
  {/snippet}
  <dl class="engines">
    {#each columns as c (c.slot)}
      <div>
        <dt>{nameOf(c)}{#if c.family}, {providerName(c.family)}{/if}</dt>
        <dd>
          <p>Engine id <code class="mono">{c.engine}</code></p>
          <p>
            <span class="num">{c.runs}</span> samples, <span class="num">{c.okRuns}</span> answered,
            <span class="num">{c.errorRuns}</span> failed, {brand} named in <span class="num">{c.mentions}</span>.
          </p>
          {#if c.otherEngines.length > 0}
            <p>
              <span class="num">{c.fallbackRuns}</span>
              {c.fallbackRuns === 1 ? "answer came" : "answers came"} from a fallback engine:
              {#each c.otherEngines as e, j (e)}<code class="mono">{e}</code>{j < c.otherEngines.length - 1 ? ", " : ""}{/each}
            </p>
          {/if}
        </dd>
      </div>
    {/each}
    <div>
      <dt>Batch totals</dt>
      <dd>
        <p>
          <span class="num">{usd(totals.cost.totalUsd)}</span>{totals.cost.costIsEstimate ? " (estimated)" : ""},
          <span class="num">{int(totals.cost.inputTokens)}</span> input and <span class="num">{int(totals.cost.outputTokens)}</span>
          output tokens, <span class="num">{duration(totals.cost.avgLatencyMs)}</span> average answer time.
        </p>
      </dd>
    </div>
  </dl>
</Disclosure>

<style>
  .matrix {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  thead th {
    text-align: left;
    vertical-align: bottom;
    padding: 0 var(--s-3) var(--s-2);
    border-bottom: 1px solid var(--line-strong);
  }
  .prompt-col {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
    padding-left: 0;
  }
  .engine-col {
    width: 12.5rem;
  }
  .model {
    display: block;
    font-weight: 600;
  }
  .provider {
    display: block;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 400;
    color: var(--text-2);
  }
  tbody th,
  tbody td {
    border-bottom: 1px solid var(--line);
    padding: var(--s-3);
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
    width: 1.25rem;
    color: var(--text-2);
  }
  .ptext {
    display: grid;
    gap: var(--s-1);
    justify-items: start;
    min-width: 0;
  }
  .q {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .has-open .q {
    display: block;
  }
  .intent {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .m-engine {
    display: none;
  }
  .not-probed {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .detail-row td {
    padding: 0 0 var(--s-4);
  }
  .engines {
    display: grid;
    gap: var(--s-3);
    margin: 0;
    max-width: var(--measure);
  }
  .engines dt {
    font-weight: 600;
  }
  .engines dd {
    margin: 0;
    display: grid;
    gap: 2px;
    color: var(--text-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .engines code {
    overflow-wrap: anywhere;
    color: var(--ink);
  }

  /* ≤899px: one block per prompt, one row per engine. Nothing scrolls sideways. */
  @media (max-width: 899px) {
    .matrix,
    .matrix tbody,
    .matrix tr,
    .matrix td,
    .matrix tbody th {
      display: block;
      width: auto;
    }
    .matrix thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
    }
    .prompt-row {
      padding: var(--s-4) 0 var(--s-2);
      border-top: 1px solid var(--line);
    }
    .prompt-row:first-child {
      border-top: 0;
      padding-top: 0;
    }
    tbody th,
    tbody td {
      border-bottom: 0;
      padding: 0;
    }
    .prompt {
      padding-bottom: var(--s-3);
    }
    .q {
      -webkit-line-clamp: 3;
      line-clamp: 3;
    }
    .matrix td.cell-td {
      display: grid;
      grid-template-columns: 7rem minmax(0, 1fr);
      align-items: center;
      gap: var(--s-3);
      padding: var(--s-1) 0 var(--s-1) calc(1.25rem + var(--s-3));
    }
    .m-engine {
      display: block;
      font-size: var(--t-meta);
      line-height: var(--lh-meta);
      color: var(--text-2);
    }
    .detail-row td {
      padding: var(--s-2) 0 var(--s-4);
    }
  }
  @media (max-width: 399px) {
    .matrix td.cell-td {
      grid-template-columns: 6rem minmax(0, 1fr);
      padding-left: 0;
    }
  }
</style>
