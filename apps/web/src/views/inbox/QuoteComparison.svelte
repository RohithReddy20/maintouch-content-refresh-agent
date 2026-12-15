<script lang="ts">
  import { wordDiff } from "$lib/diff";

  let { quote, sentence, oncompare }: { quote: string; sentence: string | null; oncompare?: () => void } = $props();
  let expanded = $state(false);
  const different = $derived(sentence !== null && quote.trim() !== sentence.trim());
  const parts = $derived(expanded && different && sentence ? wordDiff(quote, sentence, { maxEdits: 200 }) : []);
  const uid = $props.id();
</script>

<div id={uid} class="quote" data-testid="quote-comparison">
  {#if parts.length}
    <div class="pair">
      <div>
        <strong>Source quote</strong>
        <p>{#each parts as part, i (i)}{#if part.type === "equal"}{part.text}{:else if part.type === "delete"}<mark>{part.text}</mark>{/if}{/each}</p>
      </div>
      <div>
        <strong>Draft sentence</strong>
        <p>{#each parts as part, i (i)}{#if part.type === "equal"}{part.text}{:else if part.type === "insert"}<mark>{part.text}</mark>{/if}{/each}</p>
      </div>
    </div>
    <p class="hint">Highlights show wording differences. Check that any limits still apply.</p>
  {:else}
    <p class="snippet">“{quote}”</p>
  {/if}
</div>
{#if different}
  <button type="button" aria-controls={uid} aria-expanded={expanded}
    onclick={() => {
      expanded = !expanded;
      if (expanded) oncompare?.();
    }}>{expanded ? "Hide comparison" : "Compare wording"}</button>
{/if}

<style>
  .quote { container-type: inline-size; }
  .snippet { border-left: 2px solid var(--line-strong); padding-left: 10px; }
  p { white-space: pre-wrap; line-height: 1.55; }
  button {
    align-self: flex-start;
    background: none;
    color: var(--ink);
    border: 0;
    padding: 0;
    min-height: 32px;
    font-weight: 550;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-3); color: var(--ink); }
  .pair div { background: var(--wash); padding: var(--s-3); border-radius: var(--r-1); }
  .pair strong { display: block; color: var(--text-2); margin-bottom: var(--s-1); }
  mark { background: var(--review-tint); color: var(--ink); text-decoration: underline; text-underline-offset: 2px; }
  .hint { margin-top: var(--s-2); }
  @container (max-width: 440px) { .pair { grid-template-columns: minmax(0, 1fr); gap: var(--s-1); } }
  @media (pointer: coarse) { button { min-height: 44px; } }
</style>
