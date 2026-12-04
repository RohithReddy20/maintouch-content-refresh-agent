<script lang="ts">
  import { dateTime, int, pathOf, plural } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { decisionProse, dedupeExamples, excludedSummary, highlightSegments } from "./brand-format";
  import Quote from "./Quote.svelte";
  import type { OfferCopyFinding } from "./types";

  let { finding, detectedAt }: { finding: OfferCopyFinding; detectedAt?: string | null } = $props();

  const EXAMPLES_FIRST = 4;
  const EVIDENCE_FIRST = 5;

  let showAllExamples = $state(false);
  let showAllEvidence = $state(false);

  const examples = $derived(dedupeExamples(finding.classes));
  const shownExamples = $derived(showAllExamples ? examples : examples.slice(0, EXAMPLES_FIRST));
  const evidence = $derived(finding.pricing.evidence);
  const shownEvidence = $derived(showAllEvidence ? evidence : evidence.slice(0, EVIDENCE_FIRST));
  const otherOfferPages = $derived(Math.max(0, finding.pagesWithOfferLanguage - finding.affectedPages));
  const skipped = $derived(excludedSummary(finding.excludedSentences));
  const pricingPath = $derived(finding.pricing.urls.length ? pathOf(finding.pricing.urls[0]) : "/pricing");
  const pageWord = $derived(finding.pageType === "blog" ? "blog posts" : `${finding.pageType} pages`);
  const heading = $derived(`${pageWord.charAt(0).toUpperCase()}${pageWord.slice(1)} make offers that ${pricingPath} doesn't support`);
  const contradicted = $derived(finding.classes.filter((c) => c.status === "contradicted").length);
</script>

<article class="offer" data-testid="finding-offer" aria-labelledby="offer-title">
  <header class="top">
    <div class="headline">
      <p class="figure">
        <span class="num big">{int(finding.affectedPages)}</span>
        <span class="num of">of {int(finding.scannedPages)}</span>
      </p>
      <div>
        <h3 id="offer-title">{heading}</h3>
        <p class="muted small">
          {int(finding.pagesWithOfferLanguage)} contain offer language at all; the other {int(otherOfferPages)} describe competitors' or generic
          offers, so they don't count.
          {#if skipped}Skipped offer sentences: {skipped}.{/if}
        </p>
      </div>
    </div>
    <Badge tone="warn">{plural(contradicted, "offer class", "offer classes")} contradicted</Badge>
  </header>

  <div class="decision">
    <p class="label small muted">Decision</p>
    <p class="decided">{decisionProse(finding.decision, finding.routeTo)}</p>
    <details>
      <summary class="small">Why one site-level fix, not per-page edits</summary>
      <p class="prose small">{finding.recommendation}</p>
    </details>
  </div>

  <div class="block">
    <h4>By offer class</h4>
    <div class="table-wrap">
      <table class="data">
        <thead>
          <tr>
            <th scope="col">Offer class</th>
            <th scope="col">Status</th>
            <th scope="col" class="r">Pages claiming it</th>
            <th scope="col" class="r">Contradicting</th>
            <th scope="col">The {finding.pageType} says</th>
            <th scope="col">{pricingPath} says</th>
          </tr>
        </thead>
        <tbody>
          {#each finding.classes as c (c.class)}
            <tr>
              <th scope="row" class="cls">{c.label}</th>
              <td>
                {#if c.status === "contradicted"}
                  <Badge tone="bad">Contradicted</Badge>
                {:else}
                  <Badge tone="ok">Consistent</Badge>
                {/if}
              </td>
              <td class="r num">{int(c.pagesWithClaim)}</td>
              <td class="r num">{int(c.contradictingPages)}</td>
              <td>
                <ul class="values">
                  {#each c.claimedValues as v (v.value)}
                    <li class:unsupported={!v.supported}>
                      {v.value} <span class="num faint">on {int(v.pages)}</span>
                    </li>
                  {/each}
                </ul>
              </td>
              <td>
                {#if c.referenceValues.length}
                  {c.referenceValues.join(", ")}
                {:else}
                  <span class="muted">Nothing</span>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>

  <div class="compare">
    <div class="col">
      <h4>What {pricingPath} says</h4>
      <p class="muted small">Quotes from the pricing page and the pricing facts in the fact store.</p>
      <div class="quotes">
        {#each shownEvidence as e, i (i)}
          <Quote cite={e.url}>
            {e.text}
            {#snippet meta()}<span>{e.source === "brand_fact" ? "Brand fact" : "Pricing page"}</span>{/snippet}
          </Quote>
        {/each}
      </div>
      {#if evidence.length > EVIDENCE_FIRST}
        <button type="button" class="more" aria-expanded={showAllEvidence} onclick={() => (showAllEvidence = !showAllEvidence)}>
          {showAllEvidence ? "Show fewer quotes" : `Show all ${int(evidence.length)} quotes`}
        </button>
      {/if}
    </div>
    <div class="col">
      <h4>What the {finding.pageType} says</h4>
      <p class="muted small">Example sentences, with the contradicted offer marked where it appears word for word.</p>
      <div class="quotes">
        {#each shownExamples as ex (ex.url + ex.sentence)}
          <Quote cite={ex.url}>
            {#each highlightSegments(ex.sentence, ex.values) as seg, i (i)}{#if seg.mark}<mark>{seg.text}</mark>{:else}{seg.text}{/if}{/each}
            {#snippet meta()}<span>Claims {ex.values.join(", ")}</span>{/snippet}
          </Quote>
        {/each}
      </div>
      {#if examples.length > EXAMPLES_FIRST}
        <button type="button" class="more" aria-expanded={showAllExamples} onclick={() => (showAllExamples = !showAllExamples)}>
          {showAllExamples ? "Show fewer examples" : `Show all ${int(examples.length)} examples`}
        </button>
      {/if}
    </div>
  </div>

  <details class="urls">
    <summary>All {int(finding.affectedUrls.length)} affected {pageWord}</summary>
    <ul>
      {#each finding.affectedUrls as url (url)}
        <li><ExternalLink href={url}>{pathOf(url)}</ExternalLink></li>
      {/each}
    </ul>
  </details>
  {#if detectedAt}<p class="xsmall faint">Computed from the latest crawl. Checked {dateTime(detectedAt)}.</p>{/if}
</article>

<style>
  .offer {
    display: grid;
    gap: var(--s-5);
    padding: var(--s-5);
    background: var(--card);
    border: 1px solid var(--hair);
    border-left: 3px solid var(--warn);
    border-radius: var(--r-md);
    min-width: 0;
  }
  .top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: var(--s-4);
  }
  .headline {
    display: flex;
    gap: var(--s-4);
    align-items: flex-start;
  }
  .figure {
    display: flex;
    flex-direction: column;
    line-height: 1;
    white-space: nowrap;
  }
  .big {
    font-size: 2.25rem;
    font-weight: 500;
    color: var(--warn);
  }
  .of {
    margin-top: var(--s-1);
    color: var(--graphite);
    font-size: var(--t-sm);
  }
  h3 {
    font-size: var(--t-lg);
    margin-bottom: var(--s-1);
  }
  h4 {
    font-size: var(--t-md);
  }
  .decision {
    display: grid;
    gap: 2px;
    padding: var(--s-3) var(--s-4);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
  .decided {
    font-weight: 600;
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
  }
  .decision details p {
    margin-top: var(--s-2);
  }
  .block {
    display: grid;
    gap: var(--s-2);
  }
  .table-wrap {
    overflow-x: auto;
  }
  th.cls {
    font-weight: 500;
    color: var(--ink);
    white-space: normal;
    min-width: 14ch;
    vertical-align: top;
    border-bottom: 1px solid var(--hair);
  }
  tbody tr:last-child th.cls {
    border-bottom: 0;
  }
  .values {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .values li.unsupported {
    color: var(--bad);
  }
  .compare {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-6);
  }
  .col {
    display: grid;
    align-content: start;
    gap: var(--s-2);
    min-width: 0;
  }
  .quotes {
    display: grid;
    gap: var(--s-3);
    margin-top: var(--s-1);
  }
  mark {
    background: var(--bad-tint);
    color: var(--bad);
    border-radius: 2px;
    padding: 0 2px;
  }
  .more {
    justify-self: start;
    border: 0;
    background: transparent;
    padding: 0;
    color: var(--act);
    font-size: var(--t-sm);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
  }
  .urls ul {
    margin: var(--s-2) 0 0;
    padding: 0;
    list-style: none;
    columns: 2 260px;
    column-gap: var(--s-6);
    font-size: var(--t-sm);
  }
  .urls li {
    break-inside: avoid;
    padding: 2px 0;
  }
  @media (max-width: 860px) {
    .compare {
      grid-template-columns: minmax(0, 1fr);
    }
    .top {
      flex-direction: column;
    }
  }
</style>
