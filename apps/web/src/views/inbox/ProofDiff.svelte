<script lang="ts">
  import { diffStats, foldUnchanged, wordDiff } from "$lib/diff";
  import { plural } from "$lib/format";

  /** Inline proof marks: deletions struck through, insertions underlined, word by word. */
  let { before, after, label = "Proposed change" }: { before: string; after: string; label?: string } = $props();

  let expanded = $state(false);
  const ops = $derived(wordDiff(before, after));
  const stats = $derived(diffStats(ops));
  const segments = $derived(expanded ? ops : foldUnchanged(ops));
  const folded = $derived(segments.some((s) => s.type === "fold"));

  /** Line breaks at the edges of a mark render outside it, so a new paragraph doesn't leave an empty tinted sliver. */
  function edges(text: string): { lead: string; core: string; trail: string } {
    const lead = /^\s*\n\s*/.exec(text)?.[0] ?? "";
    const rest = text.slice(lead.length);
    const trail = /\s*\n\s*$/.exec(rest)?.[0] ?? "";
    return { lead, core: rest.slice(0, rest.length - trail.length), trail };
  }
</script>

<figure class="proof-wrap">
  <figcaption>
    <span class="label">{label}</span>
    <span class="stats num" aria-label="{plural(stats.inserted, 'word')} inserted, {plural(stats.deleted, 'word')} deleted">
      <span class="plus">+{stats.inserted}</span> <span class="minus">−{stats.deleted}</span> words
    </span>
    {#if folded || expanded}
      <button type="button" class="toggle" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
        {expanded ? "Fold unchanged text" : "Show full text"}
      </button>
    {/if}
  </figcaption>
  <!-- One line on purpose: the block is white-space: pre-wrap, so template whitespace would render. -->
  <div class="proof">{#each segments as seg, i (i)}{#if seg.type === "equal"}<span>{seg.text}</span>{:else if seg.type === "delete" || seg.type === "insert"}{@const e = edges(seg.text)}{e.lead}{#if e.core}{#if seg.type === "delete"}<del><span class="visually-hidden">Deleted: </span>{e.core}</del>{:else}<ins><span class="visually-hidden">Inserted: </span>{e.core}</ins>{/if}{/if}{e.trail}{:else if seg.type === "fold"}<button type="button" class="fold" onclick={() => (expanded = true)}>{plural(seg.words, "unchanged word")}</button>{/if}{/each}</div>
</figure>

<style>
  .proof-wrap {
    margin: 0;
  }
  figcaption {
    display: flex;
    align-items: baseline;
    gap: var(--s-3);
    margin-bottom: var(--s-2);
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .label {
    font-weight: 500;
  }
  .plus {
    color: var(--ins-ink);
  }
  .minus {
    color: var(--del-ink);
  }
  .toggle {
    margin-left: auto;
    border: 0;
    background: none;
    padding: 0;
    color: var(--act);
    font-size: var(--t-xs);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
  }
  .proof {
    font-family: var(--font-display);
    font-size: 1.0625rem;
    line-height: 1.7;
    color: var(--graphite);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-width: 72ch;
  }
  del,
  ins {
    padding: 1px 2px;
    border-radius: 2px;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
    text-decoration-thickness: 1.5px;
  }
  del {
    color: var(--del-ink);
    background: var(--del-bg);
    text-decoration-line: line-through;
    text-decoration-color: var(--del-ink);
  }
  ins {
    color: var(--ins-ink);
    background: var(--ins-bg);
    text-decoration-line: underline;
    text-underline-offset: 4px;
    text-decoration-color: var(--ins-ink);
  }
  .fold {
    display: inline;
    margin: 0 2px;
    padding: 0 6px;
    border: 1px dashed var(--hair-strong);
    border-radius: 999px;
    background: var(--card);
    color: var(--faint);
    font-family: var(--font-ui);
    font-size: var(--t-xs);
    line-height: 1.6;
    cursor: pointer;
    vertical-align: 1px;
  }
  .fold:hover {
    color: var(--ink);
    border-color: var(--graphite);
  }
</style>
