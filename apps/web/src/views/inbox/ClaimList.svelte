<script lang="ts">
  import { dateTime, pathOf } from "$lib/format";
  import type { Attachment } from "svelte/attachments";
  import type { ClaimView } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import SavedContext from "./SavedContext.svelte";
  import QuoteComparison from "./QuoteComparison.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { CLAIM_STATUS_LABELS, CLAIM_TONE, shortUrl } from "./logic";
  import type { NumberedClaim } from "./proof";

  /**
   * Each claim, numbered to its place in the diff: verdict word (with its pixel), the claim, its source and the
   * evidence snippet. Hovering or focusing a row highlights its sentence (and pixel) through `onactive`.
   */
  let {
    items,
    sentences,
    active = null,
    onactive,
  }: { items: NumberedClaim<ClaimView>[]; sentences: string[]; active?: string | null; onactive: (id: string | null) => void } = $props();

  const track =
    (id: string): Attachment<HTMLElement> =>
    (node) => {
      const on = () => onactive(id);
      const off = () => onactive(null);
      node.addEventListener("mouseenter", on);
      node.addEventListener("mouseleave", off);
      node.addEventListener("focusin", on);
      node.addEventListener("focusout", off);
      return () => {
        node.removeEventListener("mouseenter", on);
        node.removeEventListener("mouseleave", off);
        node.removeEventListener("focusin", on);
        node.removeEventListener("focusout", off);
      };
    };
</script>

<ol class="claims">
  {#each items as { claim: c, n, sentence } (c.id)}
    <li id={"claim-" + c.id} tabindex="-1" class="claim" class:on={active === c.id} data-testid="claim" data-status={c.status} {@attach track(c.id)}>
      <span class="n num" aria-hidden="true">{n}</span>
      <div class="body">
        <p class="head">
          <span class="verdict {CLAIM_TONE[c.status]}"><span class="px" aria-hidden="true"></span>{CLAIM_STATUS_LABELS[c.status]}</span>
          <span class="text"><span class="visually-hidden">Claim {n}: </span>{c.claim}</span>
        </p>
        {#if c.sourceUrl || c.evidenceSnippet}
          <div class="source">
            {#if c.sourceUrl}<span class="url"><ExternalLink href={c.sourceUrl}>{shortUrl(c.sourceUrl)}</ExternalLink></span>{/if}
            {#if c.sourceFailure}
              <strong class="review" data-testid="source-failure">
                Latest source scan failed{c.sourceFailure.status ? ` (HTTP ${c.sourceFailure.status})` : ""}{c.sourceFailure.at ? ` · ${dateTime(c.sourceFailure.at)}` : ""}
              </strong>
              {#if c.sourceUrl}<a href={router.href("runs", null, { section: "manual", scan: pathOf(c.sourceUrl) })}>Set up a source rescan</a>{/if}
            {/if}
            {#if c.sourceCrawledAt && (!c.context || c.sourceFailure)}<span class="meta">Source saved {dateTime(c.sourceCrawledAt)}</span>{/if}
            {#if c.evidenceSnippet}
              {#if !c.evidenceVerbatim && !c.sourceFailure}
                <strong class="review">Could not confirm this quote in the source</strong>
              {:else if c.downgradedFrom && !c.sourceFailure}
                <strong class="review">Quote found · Check what it supports</strong>
              {/if}
              <QuoteComparison quote={c.evidenceSnippet}
                sentence={sentence === null || c.sourceFailure || !c.evidenceVerbatim ? null : sentences[sentence] ?? null} />
              {#if c.context && !c.sourceFailure}
                <SavedContext context={c.context} quote={c.evidenceSnippet} at={c.sourceCrawledAt} />
              {/if}
            {/if}
          </div>
        {/if}
        {#if c.status !== "verified" && (c.reasoning || c.downgradedFrom || c.origin === "deterministic")}
          {@const [reason = "", ...notes] = c.reasoning.split(" Verifier said: ")}
          <p class="why">{reason.replace(/^\[deterministic\] downgraded verified → needs_review: /, "")}</p>
          {#if notes.length}
            <details class="why">
              <summary>Original verifier reasoning</summary>
              <p>{notes.join(" Verifier said: ")}</p>
            </details>
          {/if}
        {/if}
      </div>
    </li>
  {/each}
</ol>

<style>
  .claims {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .claim {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: var(--s-2);
    padding: 12px var(--s-2) 12px 0;
    scroll-margin-block: 96px;
    border-top: 1px solid var(--line);
    border-radius: var(--r-1);
    transition: background-color var(--d-hover) var(--ease-out);
  }
  .claim:first-child {
    border-top: 0;
  }
  .claim.on {
    background: var(--wash);
  }
  .n {
    justify-self: end;
    font-size: var(--t-meta);
    line-height: var(--lh-ui);
    font-weight: 600;
    color: var(--text-2);
  }
  .on .n {
    color: var(--ink);
  }
  .body {
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .head {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    min-width: 0;
  }
  .verdict {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--t-meta);
    font-weight: 600;
    width: 92px;
  }
  .verdict .px {
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
  }
  .ok {
    color: var(--ok);
  }
  .ok .px {
    background: var(--ok-fill);
  }
  .review {
    color: var(--review);
  }
  .review .px {
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .bad {
    color: var(--bad);
  }
  .bad .px {
    background: var(--bad-fill);
  }
  .text {
    min-width: 0;
  }
  .source {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    padding-left: calc(92px + var(--s-2));
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .why {
    padding-left: calc(92px + var(--s-2));
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .why summary {
    cursor: pointer;
    min-height: 28px;
    padding-block: 4px;
  }
  @media (max-width: 599px) {
    .verdict { width: auto; }
    .head {
      display: grid;
      gap: 0;
    }
    .source,
    .why {
      padding-left: 0;
    }
  }
  @media (pointer: coarse) { .url :global(a) { display: inline-flex; align-items: center; min-height: 40px; } }
</style>
