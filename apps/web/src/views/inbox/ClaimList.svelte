<script lang="ts">
  import type { ClaimView } from "$lib/api";
    import Badge from "$lib/ui/Badge.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { CLAIM_STATUS_LABELS, CLAIM_STATUS_TONE, shortUrl } from "./logic";

  let { claims }: { claims: ClaimView[] } = $props();

  // Worst first: what blocks or needs a look comes before what is already grounded.
  const ORDER = { ungrounded: 0, needs_review: 1, verified: 2 } as const;
  const sorted = $derived([...claims].sort((a, b) => ORDER[a.status] - ORDER[b.status]));
</script>

{#if claims.length === 0}
  <p class="muted small">No factual claims in this change.</p>
{:else}
  <ul class="claims">
    {#each sorted as c (c.id)}
      <li class="claim {c.status}" data-testid="claim" data-status={c.status}>
        <div class="meta">
          <Badge tone={CLAIM_STATUS_TONE[c.status]}>{CLAIM_STATUS_LABELS[c.status]}</Badge>
          <span class="xsmall muted">{c.claimType}</span>
          {#if c.downgradedFrom}
            <span class="xsmall muted">downgraded from {CLAIM_STATUS_LABELS[c.downgradedFrom].toLowerCase()}</span>
          {/if}
          {#if c.origin === "deterministic"}
            <span class="xsmall muted" title="Raised by the deterministic number and name check, not the LLM verifier">deterministic check</span>
          {/if}
        </div>
        <p class="text">{c.claim}</p>
        {#if c.evidenceSnippet}
          <blockquote>
            <p>“{c.evidenceSnippet}”</p>
            {#if c.sourceUrl}
              <footer class="xsmall">
                <ExternalLink href={c.sourceUrl}>{shortUrl(c.sourceUrl)}</ExternalLink>
                {#if c.evidenceVerbatim}<span class="faint">{" · found verbatim"}</span>{/if}
              </footer>
            {/if}
          </blockquote>
        {:else if c.sourceUrl}
          <p class="xsmall"><ExternalLink href={c.sourceUrl}>{shortUrl(c.sourceUrl)}</ExternalLink></p>
        {/if}
        {#if c.status !== "verified" && c.reasoning}
          <p class="xsmall muted why">{c.reasoning}</p>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .claims {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-3);
  }
  .claim {
    padding-left: var(--s-3);
    border-left: 2px solid var(--hair-strong);
    display: grid;
    gap: var(--s-1);
  }
  .verified {
    border-left-color: var(--ok-line);
  }
  .needs_review {
    border-left-color: var(--warn);
  }
  .ungrounded {
    border-left-color: var(--bad);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  .text {
    font-size: var(--t-sm);
  }
  blockquote {
    margin: 0;
    padding: var(--s-1) var(--s-3);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
  blockquote p {
    font-family: var(--font-display);
    font-size: var(--t-sm);
    color: var(--graphite);
    font-style: italic;
    overflow-wrap: anywhere;
  }
  blockquote footer {
    margin-top: 2px;
  }
  .why {
    max-width: 72ch;
  }
</style>
