<script lang="ts">
  import { duration, int, usd } from "$lib/format";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { highlightSegments, isFullAnswer, modelName, plainAnswer, urlLabel } from "./aeo";
  import type { MatrixSlot } from "./types";

  /** The actual answers behind one matrix cell (research-products "View executions"): the evidence for the count. */
  let {
    id,
    cell,
    brand,
    brandDomain,
    primaryEngine,
    heading,
    onclose,
  }: {
    id: string;
    cell: MatrixSlot;
    brand: string;
    brandDomain: string | null;
    primaryEngine: string;
    heading: string;
    onclose: () => void;
  } = $props();

  const SOURCES_SHOWN = 5;
  let allSources = $state<Record<string, boolean>>({});

  const samples = $derived([...cell.samples].sort((a, b) => a.runIndex - b.runIndex));
</script>

<div {id} class="samples" role="region" aria-label={heading}>
  <div class="head">
    <h3>{heading}</h3>
    <Button size="sm" variant="ghost" onclick={onclose}>Hide answers</Button>
  </div>

  <div class="grid">
    {#each samples as s (s.id)}
      {@const sources = s.citedUrls.length > 0 ? s.citedUrls : s.citedDomains}
      {@const shown = allSources[s.id] ? sources : sources.slice(0, SOURCES_SHOWN)}
      <article class="sample">
        <header>
          <h4>Sample <span class="num">{s.runIndex}</span></h4>
          {#if s.status === "error"}
            <span class="verdict"><i class="sq bad" aria-hidden="true"></i>Probe failed</span>
          {:else}
            <span class="verdict">
              <i class="sq" class:ok={s.brandMentioned} class:idle={!s.brandMentioned} aria-hidden="true"></i>
              {s.brandMentioned ? `${brand} named` : `${brand} not named`}
            </span>
            <span class="verdict sub">{s.domainUrl ? "Website URL present · unverified" : s.brandCited ? "Domain text only" : "Domain absent"}</span>
          {/if}
        </header>

        {#if s.status === "error"}
          <p class="error">This probe failed{#if s.error}: {s.error}{/if}. It isn't counted as "not named".</p>
        {:else}
          <blockquote class="answer">
            {#each highlightSegments(plainAnswer(s.answerExcerpt), [brand, brandDomain]) as seg, j (j)}{#if seg.hit}<mark>{seg.text}</mark>{:else}{seg.text}{/if}{/each}{#if !isFullAnswer(s.answerExcerpt, s.answerChars)}…{/if}
          </blockquote>
          <p class="meta">
            {#if isFullAnswer(s.answerExcerpt, s.answerChars)}
              Full answer, <span class="num">{int(s.answerChars)}</span> characters.
            {:else}
              First <span class="num">{int(s.answerExcerpt.length)}</span> of <span class="num">{int(s.answerChars)}</span> characters.
            {/if}
            Answered in <span class="num">{duration(s.latencyMs)}</span> for
            <span class="num">{usd(s.costUsd)}</span>{s.costIsEstimate ? " (estimated)" : ""}.
          </p>
        {/if}
        <p class="meta">
          {s.status === "ok" ? "Answered by" : "Attempted with"} {modelName(s.model) ?? s.engine}
          {#if s.fallbackFrom} · Fallback after {s.fallbackFrom} failed{:else if s.engine !== primaryEngine} · Different engine in this slot{/if}
        </p>

        <dl>
          <div>
            <dt>Brands named in the answer</dt>
            <dd class="chips">
              {#each s.competitorsMentioned as name, j (j)}<span class="chip">{name}</span>{:else}<span class="none">None</span>{/each}
            </dd>
          </div>
          <div>
            <dt>Unverified references <span class="num">{sources.length}</span></dt>
            <dd>
              {#if sources.length === 0}
                <span class="none">None</span>
              {:else}
                <ul class="sources">
                  {#each shown as src (src)}
                    <li>
                      {#if s.citedUrls.length > 0}
                        <ExternalLink href={src} title={src}>{urlLabel(src)}</ExternalLink>
                      {:else}
                        {src}
                      {/if}
                    </li>
                  {/each}
                </ul>
                {#if sources.length > SOURCES_SHOWN}
                  <Button size="sm" variant="ghost" onclick={() => (allSources = { ...allSources, [s.id]: !allSources[s.id] })}>
                    {allSources[s.id] ? `Show the first ${SOURCES_SHOWN}` : `Show all ${sources.length} sources`}
                  </Button>
                {/if}
              {/if}
            </dd>
          </div>
        </dl>
      </article>
    {/each}
  </div>
</div>

<style>
  .samples {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4);
    background: var(--canvas);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-3);
  }
  .head h3 {
    font-size: var(--t-ui);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(13.5rem, 1fr));
    gap: var(--s-3);
  }
  .sample {
    display: grid;
    gap: var(--s-3);
    align-content: start;
    padding: var(--s-3) var(--s-4) var(--s-4);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    background: var(--surface);
    min-width: 0;
  }
  header {
    display: grid;
    gap: 2px;
  }
  h4 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  .verdict {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
  }
  .verdict.sub {
    padding-left: calc(10px + var(--s-2));
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .sq {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .sq.ok {
    background: var(--ok-fill);
  }
  .sq.bad {
    background: var(--bad-fill);
  }
  .sq.idle {
    box-shadow: inset 0 0 0 2px var(--line-strong);
  }
  .answer {
    margin: 0;
    padding: 0 0 0 var(--s-3);
    border-left: 2px solid var(--line-strong);
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* A brand mention: named is good news, so it takes the ok tint with an ok underline. */
  mark {
    background: var(--ok-tint);
    color: var(--ink);
    box-shadow: inset 0 -2px 0 var(--ok-fill);
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .error {
    color: var(--bad);
  }
  dl {
    display: grid;
    gap: var(--s-3);
    margin: 0;
    padding-top: var(--s-3);
    border-top: 1px solid var(--line);
  }
  dt {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
    margin-bottom: var(--s-1);
  }
  dd {
    margin: 0;
    min-width: 0;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1);
  }
  .chip {
    padding: 0 6px;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
    font-size: var(--t-meta);
    line-height: 18px;
  }
  .none {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .sources {
    list-style: none;
    margin: 0 0 var(--s-1);
    padding: 0;
    display: grid;
    gap: 2px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .sources li {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 599px) {
    .samples {
      padding: var(--s-3);
    }
    .sample {
      padding: var(--s-3);
    }
  }
</style>
