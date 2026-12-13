<script lang="ts">
  import { foldUnchanged, wordDiff } from "$lib/diff";
  import { plural } from "$lib/format";
  import { proofPieces, type SentenceSpan } from "./proof";

  /**
   * The change in Google Docs suggestion mode (DESIGN_PLAN.md §2): removed words struck through in text-2, the agent's
   * proposed words in ink on the signal tint with a 2px signal underline. Once decided the tint drops to neutral.
   * Claims are numbered after the sentence they talk about; the active claim's sentence is highlighted.
   */
  let {
    before,
    after,
    spans,
    markers,
    active = null,
    tone = "proposed",
  }: {
    before: string;
    after: string;
    /** Sentences of `after` (proof.ts sentenceSpans). */
    spans: SentenceSpan[];
    /** Sentence index → claim numbers to show after it. */
    markers: Map<number, number[]>;
    /** Sentence to highlight (the hovered or focused claim's). */
    active?: number | null;
    /** proposed = awaiting you (signal tint); settled = approved or edited (neutral); rejected = won't ship. */
    tone?: "proposed" | "settled" | "rejected";
  } = $props();

  let expanded = $state(false);
  const ops = $derived(wordDiff(before, after));
  const segments = $derived(expanded ? ops : foldUnchanged(ops));
  const folded = $derived(segments.some((s) => s.type === "fold"));
  const pieces = $derived(proofPieces(segments, spans, markers));
  /** A run of inserted (or deleted) pieces is cut at sentence edges; only its first piece is announced. */
  const announce = $derived.by(() => {
    let prev: string | null = null;
    return pieces.map((p) => {
      if (p.kind === "marker") return false;
      const first = p.kind !== prev;
      prev = p.kind;
      return first && p.text.trim() !== "";
    });
  });
  /** Whitespace at the edge of a run (next to a claim marker) stays plain, so no stray tinted sliver hangs off it. */
  const plain = $derived(
    pieces.map((p, i) => {
      if ((p.kind !== "insert" && p.kind !== "delete") || p.text.trim() !== "") return false;
      return pieces[i - 1]?.kind !== p.kind || pieces[i + 1]?.kind !== p.kind;
    }),
  );

  /** Line breaks at the edges of a mark render outside it, so a new paragraph doesn't leave an empty tinted sliver. */
  function edges(text: string): { lead: string; core: string; trail: string } {
    const lead = /^\s*\n\s*/.exec(text)?.[0] ?? "";
    const rest = text.slice(lead.length);
    const trail = /\s*\n\s*$/.exec(rest)?.[0] ?? "";
    return { lead, core: rest.slice(0, rest.length - trail.length), trail };
  }
</script>

<div class="proof-wrap">
  <!-- One line on purpose: the block is white-space: pre-wrap, so template whitespace would render. -->
  <div class="proof {tone}">{#each pieces as p, i (i)}{#if p.kind === "equal"}<span class:hl={active !== null && p.sentence === active}>{p.text}</span>{:else if plain[i] && (p.kind === "insert" || p.kind === "delete")}{p.text}{:else if p.kind === "insert" || p.kind === "delete"}{@const e = edges(p.text)}{e.lead}{#if e.core}{#if p.kind === "delete"}<del class:hl={active !== null && p.sentence === active}>{#if announce[i]}<span class="visually-hidden">{"Deleted: "}</span>{/if}{e.core}</del>{:else}<ins class:hl={active !== null && p.sentence === active}>{#if announce[i]}<span class="visually-hidden">{"Inserted: "}</span>{/if}{e.core}</ins>{/if}{/if}{e.trail}{:else if p.kind === "fold"}<button type="button" class="fold" onclick={() => (expanded = true)}>{plural(p.words, "unchanged word")}</button>{:else if p.kind === "marker"}<sup class="cn num" class:hl={active !== null && p.sentence === active}><span class="visually-hidden">{p.numbers.length > 1 ? "claims " : "claim "}</span>{p.numbers.join(",")}</sup>{/if}{/each}</div>
  {#if folded || expanded}
    <button type="button" class="toggle" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      {expanded ? "Fold unchanged text" : "Show the full section"}
    </button>
  {/if}
</div>

<style>
  .proof-wrap {
    display: grid;
    gap: var(--s-1);
    justify-items: start;
    min-width: 0;
  }
  del + ins, ins + del { margin-inline-start: 0.28em; }
  .proof {
    font-size: var(--t-read);
    line-height: var(--lh-read);
    color: var(--ink);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-width: var(--measure);
  }
  .proof span,
  del,
  ins {
    transition: background-color var(--d-hover) var(--ease-out);
  }
  del {
    color: var(--del-ink);
    text-decoration-line: line-through;
    text-decoration-thickness: 1px;
    text-decoration-color: var(--del-ink);
  }
  ins {
    color: var(--ins-ink);
    background: var(--ins-bg);
    text-decoration-line: underline;
    text-decoration-thickness: 2px;
    text-decoration-color: var(--ins-mark);
    text-underline-offset: 4px;
  }
  /* Decided: the proposal is no longer your move, so the tint drops to neutral. */
  .settled ins {
    background: var(--wash);
    text-decoration-color: var(--line-strong);
  }
  .rejected ins {
    background: transparent;
    color: var(--text-2);
    text-decoration-style: dotted;
    text-decoration-color: var(--line-strong);
  }
  .proof span.hl,
  del.hl {
    background: var(--wash-strong);
  }
  ins.hl {
    background: var(--signal-line);
  }
  .settled ins.hl,
  .rejected ins.hl {
    background: var(--wash-strong);
  }
  .cn {
    margin-left: 1px;
    padding: 0 3px;
    border-radius: var(--r-1);
    font-size: var(--t-meta);
    line-height: 1;
    font-weight: 600;
    color: var(--text-2);
  }
  .cn.hl {
    background: var(--ink);
    color: var(--surface);
  }
  .fold {
    display: inline-block;
    min-height: 28px;
    margin: 0 2px;
    padding: 0 6px;
    border: 1px dashed var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
    color: var(--text-2);
    font-size: var(--t-meta);
    line-height: 1.6;
    vertical-align: 1px;
  }
  .toggle {
    min-height: 32px;
    border: 0;
    background: none;
    padding: 0;
    color: var(--text-2);
    font-size: var(--t-meta);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  @media (pointer: coarse) { .toggle { min-height: 44px; } }
  @media (hover: hover) and (pointer: fine) {
    .fold:hover,
    .toggle:hover {
      color: var(--ink);
      border-color: var(--ink);
      text-decoration-color: var(--ink);
    }
  }
</style>
