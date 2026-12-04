<script lang="ts">
  import { duration, int, usd } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import { isFullAnswer } from "./aeo";
  import type { MatrixSlot } from "./types";

  let { id, cell, label, brand }: { id: string; cell: MatrixSlot; label: string; brand: string } = $props();

  /** Answers are markdown; collapse blank lines so the excerpt reads as one block. */
  const compact = (text: string) => text.replace(/\n\s*\n+/g, "\n").trim();
</script>

<div {id} class="samples" role="region" aria-label={label}>
  {#each cell.samples as s (s.id)}
    <article class="sample">
      <header>
        <h4>Sample <span class="num">{s.runIndex}</span></h4>
        <code class="engine">{s.engine}</code>
        {#if s.fallbackFrom}<Badge tone="warn">fallback from {s.fallbackFrom}</Badge>{/if}
        <span class="facts xsmall muted">
          <span class="num">{duration(s.latencyMs)}</span>
          <span class="num">{usd(s.costUsd)}</span>{#if s.costIsEstimate}&nbsp;est.{/if}
        </span>
        <span class="flags">
          <Badge tone={s.brandMentioned ? "ok" : "neutral"}>{s.brandMentioned ? `${brand} named` : `${brand} not named`}</Badge>
          <Badge tone={s.brandCited ? "ok" : "neutral"}>{s.brandCited ? "Domain cited" : "Domain not cited"}</Badge>
        </span>
      </header>

      {#if s.status === "error"}
        <p class="error small">This probe failed{#if s.error}: {s.error}{/if}. It is not counted as "not named".</p>
      {:else}
        <blockquote class="answer">{compact(s.answerExcerpt)}{#if !isFullAnswer(s.answerExcerpt, s.answerChars)}…{/if}</blockquote>
        <p class="xsmall faint">
          {#if isFullAnswer(s.answerExcerpt, s.answerChars)}
            Full answer, <span class="num">{int(s.answerChars)}</span> characters
          {:else}
            First <span class="num">{int(s.answerExcerpt.length)}</span> of <span class="num">{int(s.answerChars)}</span> characters
          {/if}
        </p>
      {/if}

      <dl>
        <div>
          <dt>Named in the answer</dt>
          <dd>
            {#each s.competitorsMentioned as name, i (i)}<span class="chip">{name}</span>{:else}<span class="faint">None</span>{/each}
          </dd>
        </div>
        <div>
          <dt>Cited domains</dt>
          <dd>
            {#each s.citedDomains as d, i (i)}<span class="chip mono">{d}</span>{:else}<span class="faint">None</span>{/each}
          </dd>
        </div>
      </dl>
    </article>
  {/each}
</div>

<style>
  .samples {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--s-3);
    padding: var(--s-3) 0 var(--s-2);
  }
  .sample {
    display: grid;
    gap: var(--s-2);
    align-content: start;
    padding: var(--s-3);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    background: var(--card);
    min-width: 0;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-1) var(--s-2);
  }
  h4 {
    margin: 0;
    font-size: var(--t-sm);
    font-weight: 600;
  }
  .engine {
    font-size: var(--t-xs);
    color: var(--graphite);
    overflow-wrap: anywhere;
  }
  .facts {
    display: inline-flex;
    gap: var(--s-2);
  }
  .flags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1);
    width: 100%;
  }
  .answer {
    margin: 0;
    padding: var(--s-2) var(--s-3);
    border-left: 2px solid var(--hair-strong);
    background: var(--canvas);
    font-size: var(--t-sm);
    line-height: var(--lh-prose);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .error {
    color: var(--bad);
  }
  dl {
    display: grid;
    gap: var(--s-2);
    margin: 0;
  }
  dt {
    font-size: var(--t-xs);
    color: var(--graphite);
    margin-bottom: 2px;
  }
  dd {
    margin: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    font-size: var(--t-xs);
  }
  .chip {
    padding: 0 6px;
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    background: var(--wash);
    line-height: 20px;
    white-space: nowrap;
  }
</style>
