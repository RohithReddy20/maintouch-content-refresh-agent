<script lang="ts">
  import type { EvidenceContext } from "@maintouch/shared";
  import { dateTime } from "$lib/format";

  let { context, quote, at }: { context: EvidenceContext; quote: string; at?: string | null } = $props();
  const notes = {
    missing: "The quote is missing from the latest saved source.",
    multiple: "This quote appears more than once. Open the source to check which passage applies.",
    unavailable: "No matching page was available in this website’s saved crawl.",
    formatting: "Formatting differs in the saved page. Open the source to check the surrounding text.",
    ambiguous_table: "The column headings could not be matched reliably. Check the table in the source.",
  };
</script>

{#if context.kind === "table" || context.kind === "passage"}
  <details data-testid="saved-context">
    <summary>{context.kind === "table" ? "Compare table columns" : "Read surrounding text"}</summary>
    <section aria-label="Context from saved page">
      <p class="meta">Saved {at ? dateTime(at) : "date unknown"} · For your review only</p>
      {#if context.kind === "passage"}
        <p class="passage">{context.before}<mark>{quote.trim()}</mark>{context.after}</p>
      {:else}
        <dl>
          {#each context.columns as column}
            <div>
              <dt>{column.header}</dt>
              <dd>{column.value || "Empty cell"}</dd>
            </div>
          {/each}
        </dl>
      {/if}
      <p class="meta">The original check used the quote above. This context doesn’t change the verdict.</p>
    </section>
  </details>
{:else}
  <p class="note" data-testid="context-status">{notes[context.kind]}</p>
{/if}

<style>
  details { min-width: 0; }
  summary {
    cursor: pointer;
    font-weight: 550;
    color: var(--ink);
    padding-block: var(--s-2);
    min-height: 36px;
  }
  section {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3);
    margin-bottom: var(--s-2);
    background: var(--surface);
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    color: var(--ink);
  }
  .meta { color: var(--text-2); }
  .note { color: var(--review); }
  .passage { font-size: var(--t-ui); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
  mark {
    background: var(--signal-tint); color: var(--ink);
    box-shadow: inset 0 -2px var(--signal-line);
  }
  dl { margin: 0; }
  dl div {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    gap: var(--s-3);
    padding-block: var(--s-2);
    border-top: 1px solid var(--line);
  }
  dl div:first-child { border-top: 0; }
  dt, dd {
    min-width: 0;
    margin: 0;
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    overflow-wrap: anywhere;
  }
  dd { font-weight: 600; }
  @media (max-width: 480px) {
    dl div { grid-template-columns: minmax(0, 1fr); gap: 3px; }
  }
  @media (pointer: coarse), (max-width: 639px) {
    summary { min-height: 44px; padding-block: 12px; }
  }
</style>
