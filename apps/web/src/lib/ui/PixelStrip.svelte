<script lang="ts" module>
  /** ok = verified/approved (filled green) · review = needs a look (hollow ochre) · bad = ungrounded/blocked (filled red)
   *  signal = awaiting your decision (filled orange) · idle = nothing yet / not named (hollow grey). */
  export type PixelTone = "ok" | "review" | "bad" | "signal" | "idle";
  export interface PixelCell {
    tone: PixelTone;
    /** Accessible name for this cell when the strip is interactive. */
    label?: string;
    /** Stable id, reported to `onfocuscell` (e.g. a claim id). */
    id?: string;
  }
  export type PixelCounts = Partial<Record<PixelTone, number>>;

  const ORDER: PixelTone[] = ["ok", "review", "bad", "signal", "idle"];

  /** Counts → cells in the canonical order (ok, review, bad, signal, idle). */
  export function cellsFromCounts(counts: PixelCounts): PixelCell[] {
    const out: PixelCell[] = [];
    for (const tone of ORDER) for (let i = 0; i < Math.max(0, counts[tone] ?? 0); i++) out.push({ tone });
    return out;
  }
</script>

<script lang="ts">
  import { DUR, pop } from "../motion";

  /**
   * The signature element: verification drawn as pixels, one square per claim / sample / case.
   * Colour is never the only carrier: verified and blocked are filled, needs-review and empty are hollow.
   */
  let {
    cells,
    counts,
    label,
    size = "md",
    columns,
    max,
    interactive = false,
    active = null,
    stagger = false,
    onfocuscell,
    onselect,
    testid,
  }: {
    cells?: PixelCell[];
    counts?: PixelCounts;
    /** Summary for assistive tech, e.g. "13 verified, 2 need review, 0 ungrounded". */
    label: string;
    size?: "xs" | "sm" | "md" | "lg";
    /** Wrap into a grid this many cells wide (e.g. 13 for a 65-cell proof block). */
    columns?: number;
    /** Show at most this many cells, then "+N". */
    max?: number;
    /** Each cell becomes a focusable button that reports hover/focus through `onfocuscell`. */
    interactive?: boolean;
    active?: string | null;
    /** Stagger the success pop left to right (the bulk-approve moment). */
    stagger?: boolean;
    onselect?: (id: string) => void;
    onfocuscell?: (id: string | null) => void;
    testid?: string;
  } = $props();

  const all = $derived(cells ?? cellsFromCounts(counts ?? {}));
  const shown = $derived(max !== undefined && all.length > max ? all.slice(0, max) : all);
  const overflow = $derived(all.length - shown.length);
</script>

{#if interactive}
  <span class="strip {size}" class:grid={!!columns} style:--cols={columns} role="group" aria-label={label} data-testid={testid}>
    {#each shown as c, i (c.id ?? i)}
      {#key c.tone}
        <button
          type="button"
          class="px {c.tone}"
          class:on={active !== null && c.id === active}
          aria-label={c.label ?? c.tone}
          onclick={() => c.id && onselect?.(c.id)}
          onmouseenter={() => onfocuscell?.(c.id ?? null)}
          onmouseleave={() => onfocuscell?.(null)}
          onfocus={() => onfocuscell?.(c.id ?? null)}
          onblur={() => onfocuscell?.(null)}
          in:pop={{ delay: stagger ? i * DUR.stagger : 0 }}
        ></button>
      {/key}
    {/each}
    {#if overflow > 0}<span class="more num">+{overflow}</span>{/if}
  </span>
{:else}
  <span class="strip {size}" class:grid={!!columns} style:--cols={columns} role="img" aria-label={label} data-testid={testid}>
    {#each shown as c, i (c.id ?? i)}
      {#key c.tone}
        <span class="px {c.tone}" in:pop={{ delay: stagger ? i * DUR.stagger : 0 }}></span>
      {/key}
    {/each}
    {#if overflow > 0}<span class="more num" aria-hidden="true">+{overflow}</span>{/if}
  </span>
{/if}

<style>
  .strip {
    --px: 10px;
    --gap: 2px;
    --ring: 2px;
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gap);
    vertical-align: middle;
  }
  .sm {
    --px: 8px;
    --ring: 1.5px;
  }
  .xs {
    --px: 6px;
    --ring: 1.5px;
  }
  .lg {
    --px: 12px;
    --gap: 3px;
  }
  .grid {
    display: inline-grid;
    grid-template-columns: repeat(var(--cols), var(--px));
  }
  .px {
    display: block;
    width: var(--px);
    height: var(--px);
    padding: 0;
    border: 0;
    border-radius: var(--r-px);
    background: transparent;
  }
  .ok {
    background: var(--ok-fill);
  }
  .bad {
    background: var(--bad-fill);
  }
  .signal {
    background: var(--signal);
  }
  .review {
    box-shadow: inset 0 0 0 var(--ring) var(--review-ring);
  }
  /* Hollow grey still carries meaning ("not named", "not yet"), so it meets 3:1 non-text contrast. */
  .idle {
    box-shadow: inset 0 0 0 var(--ring) var(--line-input);
  }
  button.px {
    cursor: pointer;
    transition: outline-color var(--d-exit) var(--ease-out);
    outline: 1px solid transparent;
    outline-offset: 1px;
  }
  button.px:hover,
  button.px.on {
    outline-color: var(--ink);
  }
  button.px:focus-visible {
    outline: 2px solid var(--ink);
    outline-offset: 1px;
  }
  .more {
    margin-left: 4px;
    font-size: var(--t-meta);
    line-height: 1;
    color: var(--text-2);
  }
  .strip button.px { width: 26px; height: 26px; border: 7px solid transparent; background-clip: padding-box; border-radius: 8px; }
  .strip button.px.review { box-shadow: inset 0 0 0 2px var(--review-ring); }
  .strip[role="group"] { display: flex; flex-wrap: wrap; gap: 0; }
  @media (pointer: coarse) { .strip button.px { width: 40px; height: 42px; border-width: 14px; } }
</style>
