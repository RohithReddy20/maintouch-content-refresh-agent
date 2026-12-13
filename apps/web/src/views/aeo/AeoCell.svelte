<script lang="ts">
  import PixelStrip, { type PixelCell } from "$lib/ui/PixelStrip.svelte";
  import { sampleTones, stabilityDots, stabilityTone } from "./aeo";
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
  // One pixel per sample in run order (DESIGN_PLAN §6): filled = named, hollow = not named, red = the probe failed.
  const pixels = $derived<PixelCell[]>(
    cell.samples.length > 0
      ? sampleTones(cell.samples).map((t) => ({ tone: t }))
      : stabilityDots(cell.mentions, cell.okRuns).map((named) => ({ tone: named ? "ok" : "idle" })),
  );
  const errored = $derived(cell.runs - cell.okRuns);
  // Static label: aria-expanded carries the open or closed state.
  const aria = $derived(
    `Prompt ${promptIndex}, ${engineLabel}: named in ${cell.mentions} of ${cell.okRuns} answers, ` +
      `domain appears in ${cell.cited}` +
      (errored > 0 ? `, ${errored} failed` : "") +
      `. Answers`,
  );
</script>

<button
  type="button"
  class="cell"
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
  <span class="main">
    <PixelStrip cells={pixels} size="sm" label={`${cell.mentions} of ${cell.okRuns} named`} />
    {#if tone === "none"}
      <span class="word">No answer</span>
    {:else}
      <span class="k num">{cell.mentions}/{cell.okRuns}</span>
      <span class="word">named</span>
    {/if}
  </span>
  <span class="meta">
    <span>Domain appears in <span class="num">{cell.cited}</span></span>
    {#if errored > 0}<span class="bad-text"><span class="num">{errored}</span> failed</span>{/if}
    {#if cell.fallbackRuns > 0}<span><span class="num">{cell.fallbackRuns}</span> by fallback</span>{/if}
  </span>
  <svg class="chev" class:up={expanded} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <path d="M1.5 3.5L5 7l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" />
  </svg>
</button>

<style>
  .cell {
    position: relative;
    display: grid;
    gap: var(--s-1);
    width: 100%;
    min-height: 44px;
    text-align: left;
    padding: var(--s-2) var(--s-6) var(--s-2) var(--s-3);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    transition:
      background-color var(--d-hover) var(--ease-out),
      border-color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .cell:hover {
      background: var(--wash);
      border-color: var(--line-strong);
    }
  }
  .cell[aria-expanded="true"] {
    border-color: var(--ink);
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--s-2);
  }
  .k {
    font-size: var(--t-read);
    line-height: var(--lh-ui);
    font-weight: 600;
  }
  .word {
    color: var(--text-2);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--s-3);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .chev {
    position: absolute;
    top: 50%;
    right: var(--s-3);
    margin-top: -5px;
    color: var(--text-2);
  }
  .chev.up {
    transform: rotate(180deg);
  }
</style>
