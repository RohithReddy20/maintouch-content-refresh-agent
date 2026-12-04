<script lang="ts">
  import { stabilityDots, stabilityTone } from "./aeo";
  import type { MatrixSlot } from "./types";

  let {
    cell,
    engineLabel,
    promptIndex,
    expanded,
    controls,
    ontoggle,
  }: {
    cell: MatrixSlot;
    engineLabel: string;
    promptIndex: number;
    expanded: boolean;
    controls: string;
    ontoggle: () => void;
  } = $props();

  const tone = $derived(stabilityTone(cell.mentions, cell.okRuns));
  const dots = $derived(stabilityDots(cell.mentions, cell.okRuns));
  const errored = $derived(cell.runs - cell.okRuns);
  // Static label: aria-expanded carries the open/closed state.
  const aria = $derived(
    `Prompt ${promptIndex}, ${engineLabel}: named in ${cell.mentions} of ${cell.okRuns} answers, ` +
      `brand domain cited in ${cell.cited}, ${cell.runs} samples. Answers`,
  );
</script>

<button
  type="button"
  class="cell {tone}"
  aria-expanded={expanded}
  aria-controls={controls}
  aria-label={aria}
  data-testid="aeo-cell"
  data-slot={cell.slot}
  data-mentions={cell.mentions}
  data-ok-runs={cell.okRuns}
  data-tone={tone}
  onclick={ontoggle}
>
  <span class="top">
    <span class="k num">{tone === "none" ? "—" : cell.label}</span>
    <span class="dots" aria-hidden="true">
      {#each dots as filled, i (i)}<span class="dot" class:filled></span>{/each}
    </span>
    <span class="chev" aria-hidden="true"></span>
  </span>
  <span class="meta-line">
    {#if tone === "none"}
      no successful sample
    {:else}
      <span class="num">{cell.cited}</span> cited · <span class="num">{cell.runs}</span> samples
    {/if}
  </span>
  {#if errored > 0 || cell.fallbackRuns > 0}
    <span class="meta">
      {#if errored > 0}<span class="err"><span class="num">{errored}</span> errored</span>{/if}
      {#if cell.fallbackRuns > 0}<span><span class="num">{cell.fallbackRuns}</span> via fallback</span>{/if}
    </span>
  {/if}
</button>

<style>
  .cell {
    display: grid;
    gap: 2px;
    width: 100%;
    text-align: left;
    padding: var(--s-2) var(--s-3);
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    cursor: pointer;
    transition: border-color 120ms ease, background-color 120ms ease;
  }
  .cell:hover {
    border-color: var(--hair-strong);
    background: var(--wash);
  }
  .cell[aria-expanded="true"] {
    border-color: var(--ink);
  }
  .top {
    display: flex;
    align-items: center;
    gap: var(--s-2);
  }
  .k {
    font-size: var(--t-lg);
    font-weight: 600;
    color: var(--graphite);
  }
  .gap .k {
    color: var(--bad);
  }
  .partial {
    background: var(--warn-tint);
    border-color: var(--warn-line);
  }
  .partial .k {
    color: var(--warn);
  }
  .full {
    background: var(--ok-tint);
    border-color: var(--ok-line);
  }
  .full .k {
    color: var(--ok);
  }
  .dots {
    display: inline-flex;
    gap: 3px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 1.5px solid var(--hair-strong);
  }
  .gap .dot {
    border-color: var(--bad-line);
  }
  .partial .dot.filled {
    background: var(--warn);
    border-color: var(--warn);
  }
  .full .dot.filled {
    background: var(--ok);
    border-color: var(--ok);
  }
  .chev {
    margin-left: auto;
    width: 7px;
    height: 7px;
    border-right: 1.5px solid var(--faint);
    border-bottom: 1.5px solid var(--faint);
    transform: rotate(45deg) translate(-2px, -2px);
    transition: transform 120ms ease;
  }
  .cell[aria-expanded="true"] .chev {
    transform: rotate(-135deg) translate(-1px, -1px);
  }
  .meta-line {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--s-2);
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .err {
    color: var(--bad);
  }
</style>
