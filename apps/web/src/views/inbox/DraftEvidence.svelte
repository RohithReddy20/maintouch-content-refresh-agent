<script lang="ts">
  import type { DraftInputs } from "@maintouch/shared";
  import { int, plural } from "$lib/format";

  let { inputs }: { inputs: DraftInputs | null | undefined } = $props();
</script>

<section class="inputs" data-testid="draft-inputs" aria-label="Inputs at draft time">
  {#if !inputs}
    <p>Draft inputs were not recorded for this run.</p>
  {:else}
    <h4>Inputs at draft time</h4>
    <dl>
      <div><dt>Brand facts</dt><dd>{int(inputs.facts)} supplied</dd></div>
      <div>
        <dt>Search</dt>
        <dd>
          {#if inputs.searchSource === null}
            No search data supplied
          {:else}
            {inputs.searchSource === "fixture_replay" ? "Sample data" : "Search Console"}
            {#if inputs.comparison === "available"} · Weekly comparison
            {:else if inputs.comparison === "incomplete"} · Incomplete weeks{/if}
            {#if inputs.strikingQueries} · {plural(inputs.strikingQueries, "query", "queries")} at positions 8–20{/if}
          {/if}
        </dd>
      </div>
      <div>
        <dt>AI answers</dt>
        <dd>
          {#if inputs.prompts}
            {plural(inputs.prompts, "matched prompt")} · {plural(inputs.answerSamples, "answer sample")}
          {:else}
            No answer samples supplied
          {/if}
        </dd>
      </div>
    </dl>
  {/if}
</section>

<style>
  .inputs {
    padding-block: var(--s-3);
    border-block: 1px solid var(--line);
    color: var(--text-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    overflow-wrap: anywhere;
  }
  h4 { font-size: inherit; color: var(--ink); font-weight: 600; }
  dl { display: grid; margin: var(--s-2) 0 0; gap: var(--s-1); }
  dl div { display: grid; grid-template-columns: minmax(0, 6.5em) minmax(0, 1fr); gap: var(--s-2); }
  dd { margin: 0; color: var(--ink); font-variant-numeric: tabular-nums; }
</style>
