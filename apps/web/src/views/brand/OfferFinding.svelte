<script lang="ts">
  import { MediaQuery } from "svelte/reactivity";
  import { dateTime, int, pathOf, plural, relTime } from "$lib/format";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { decisionMeaning, dedupeExamples, excludedSummary, highlightSegments, offerNextStep, ownerLabel } from "./brand-format";
  import Quote from "./Quote.svelte";
  import StatusMark from "./StatusMark.svelte";
  import type { OfferCopyFinding } from "./types";

  let { finding, detectedAt }: { finding: OfferCopyFinding; detectedAt?: string | null } = $props();

  const EXAMPLES_FIRST = 4;
  const EVIDENCE_FIRST = 5;

  let showAllExamples = $state(false);
  let showAllEvidence = $state(false);

  // One pixel per scanned post (DESIGN_PLAN §6): about 25 wide on desktop, 20 on a phone.
  const narrow = new MediaQuery("max-width: 599px");
  const columns = $derived(narrow.current ? 20 : 25);

  const examples = $derived(dedupeExamples(finding.classes));
  const shownExamples = $derived(showAllExamples ? examples : examples.slice(0, EXAMPLES_FIRST));
  const evidence = $derived(finding.pricing.evidence);
  const shownEvidence = $derived(showAllEvidence ? evidence : evidence.slice(0, EVIDENCE_FIRST));
  const fine = $derived(Math.max(0, finding.scannedPages - finding.affectedPages));
  const otherOfferPages = $derived(Math.max(0, finding.pagesWithOfferLanguage - finding.affectedPages));
  const skipped = $derived(excludedSummary(finding.excludedSentences));
  const pricingPath = $derived(finding.pricing.urls.length ? pathOf(finding.pricing.urls[0]) : "/pricing");
  const pageWord = $derived(finding.pageType === "blog" ? "blog posts" : `${finding.pageType} pages`);
  const contradicted = $derived(finding.classes.filter((c) => c.status === "contradicted").length);
</script>

<article class="offer" data-testid="finding-offer" aria-labelledby="offer-title">
  <h3 id="offer-title">Offer copy contradicts {pricingPath}</h3>

  <div class="hero">
    <div class="figure">
      <p class="display num">{int(finding.affectedPages)} of {int(finding.scannedPages)}</p>
      <p class="sentence">{pageWord} make offers that {pricingPath} doesn't support.</p>
      <p class="aside">
        {int(finding.pagesWithOfferLanguage)} mention an offer at all; the other {int(otherOfferPages)} describe competitors' or generic offers,
        so they don't count.
      </p>
    </div>
    <div class="pixels">
      <PixelStrip
        counts={{ bad: finding.affectedPages, idle: fine }}
        {columns}
        label="{int(finding.affectedPages)} of {int(finding.scannedPages)} {pageWord} contradict {pricingPath}; {int(fine)} don't"
      />
      <p class="legend">
        <StatusMark tone="bad">{int(finding.affectedPages)} contradict {pricingPath}</StatusMark>
        <StatusMark tone="idle">{int(fine)} don't</StatusMark>
      </p>
    </div>
  </div>

  <dl class="decision">
    <div>
      <dt>Owner</dt>
      <dd>{ownerLabel(finding.routeTo)}</dd>
    </div>
    <div>
      <dt>Decision</dt>
      <dd>{decisionMeaning(finding.decision)}</dd>
    </div>
    <div>
      <dt>Next step</dt>
      <dd>{offerNextStep(finding.affectedPages, pageWord, pricingPath)}</dd>
    </div>
  </dl>

  <div class="classes">
    <h4>By offer <span class="muted"><span class="num">{int(contradicted)}</span> of <span class="num">{int(finding.classes.length)}</span> contradicted</span></h4>
    <table class="data stack">
      <thead>
        <tr>
          <th scope="col">Offer</th>
          <th scope="col">Status</th>
          <th scope="col" class="r">Contradicting</th>
          <th scope="col">The {pageWord} claim</th>
          <th scope="col">{pricingPath} says</th>
        </tr>
      </thead>
      <tbody>
        {#each finding.classes as c (c.class)}
          <tr>
            <th scope="row" class="cls">{c.label}</th>
            <td data-label="Status">
              {#if c.status === "contradicted"}
                <StatusMark tone="bad">Contradicted</StatusMark>
              {:else}
                <StatusMark tone="ok">Consistent</StatusMark>
              {/if}
            </td>
            <td class="r num" data-label="Contradicting">{int(c.contradictingPages)} of {int(c.pagesWithClaim)} posts</td>
            <td data-label="The {pageWord} claim">
              <ul class="values">
                {#each c.claimedValues as v (v.value)}
                  <li>“{v.value}” <span class="muted">on <span class="num">{int(v.pages)}</span></span></li>
                {/each}
              </ul>
            </td>
            <td data-label="{pricingPath} says">
              <span class:muted={!c.referenceValues.length}>{c.referenceValues.length ? c.referenceValues.join(", ") : "Nothing"}</span>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  <div class="folds">
    <Disclosure title="What {pricingPath} says, and what the posts claim">
      {#snippet summary()}{plural(evidence.length, "quote")}, {plural(examples.length, "example")}{/snippet}
      <div class="compare">
        <div class="col">
          <h4>{pricingPath} and the fact store</h4>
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
          <h4>The {pageWord}, with the contradicted offer marked</h4>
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
      {#if skipped}<p class="skipped muted">Offer sentences the check skipped: {skipped}.</p>{/if}
    </Disclosure>

    <Disclosure title="All {int(finding.affectedUrls.length)} {pageWord} that contradict {pricingPath}">
      <ul class="urls">
        {#each finding.affectedUrls as url (url)}
          <li><ExternalLink href={url}>{pathOf(url)}</ExternalLink></li>
        {/each}
      </ul>
    </Disclosure>
  </div>

  {#if detectedAt}
    <p class="checked" title={dateTime(detectedAt)}>Checked {relTime(detectedAt)} against the latest crawl, by a deterministic check with no LLM.</p>
  {/if}
</article>

<style>
  .offer {
    display: grid;
    gap: var(--s-5);
    padding: var(--s-5) var(--s-5) var(--s-4);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    min-width: 0;
  }
  h3 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  h4 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  h4 .muted {
    font-weight: 400;
  }
  .hero {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: var(--s-5) var(--s-7);
  }
  .pixels {
    display: grid;
    gap: var(--s-2);
    flex-shrink: 0;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
  }
  .figure {
    display: grid;
    gap: var(--s-1);
    flex: 1 1 280px;
    min-width: 0;
    max-width: 52ch;
  }
  .sentence {
    font-size: var(--t-read);
    line-height: var(--lh-ui);
    font-weight: 500;
  }
  .aside {
    color: var(--text-2);
  }
  .decision {
    display: grid;
    gap: var(--s-2);
    margin: 0;
    padding: var(--s-4) 0 0;
    border-top: 1px solid var(--line);
  }
  .decision > div {
    display: grid;
    grid-template-columns: 96px minmax(0, 1fr);
    gap: var(--s-4);
  }
  dt {
    color: var(--text-2);
  }
  dd {
    margin: 0;
    max-width: var(--measure);
  }
  .classes {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  th.cls {
    font-size: var(--t-ui);
    font-weight: 500;
    color: var(--ink);
    white-space: normal;
    vertical-align: top;
    border-bottom: 1px solid var(--line);
    padding: 10px var(--s-3);
  }
  tbody tr:last-child th.cls {
    border-bottom: 0;
  }
  table.stack th:first-child,
  table.stack td:first-child {
    padding-left: 0;
  }
  .values {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .folds {
    display: grid;
  }
  .compare {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-6);
  }
  .col {
    display: grid;
    align-content: start;
    gap: var(--s-3);
    min-width: 0;
  }
  .quotes {
    display: grid;
    gap: var(--s-3);
  }
  mark {
    background: var(--bad-tint);
    color: var(--bad);
    border-radius: var(--r-1);
    padding: 0 2px;
  }
  .more {
    justify-self: start;
    border: 0;
    background: transparent;
    padding: 0;
    min-height: 24px;
    color: var(--ink);
    font-size: var(--t-meta);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  @media (pointer: coarse) {
    .more {
      min-height: 44px;
    }
  }
  .skipped {
    margin-top: var(--s-4);
    font-size: var(--t-meta);
  }
  .urls {
    margin: 0;
    padding: 0;
    list-style: none;
    columns: 2 260px;
    column-gap: var(--s-6);
  }
  .urls li {
    break-inside: avoid;
    padding: 2px 0;
  }
  .checked {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  @media (max-width: 899px) {
    .compare {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  /* Under 600px the table becomes label/value stacks: one block per offer. */
  @media (max-width: 599px) {
    .offer {
      padding: var(--s-4) var(--s-4) var(--s-3);
    }
    .decision > div {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
    }
    table.stack thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
    }
    table.stack,
    table.stack tbody,
    table.stack tr,
    table.stack th,
    table.stack td {
      display: block;
    }
    table.stack tr {
      padding: var(--s-3) 0;
      border-bottom: 1px solid var(--line);
    }
    table.stack tr:last-child {
      border-bottom: 0;
    }
    table.stack th.cls,
    table.stack td,
    table.stack td.r {
      padding: 2px 0;
      border: 0;
      text-align: left;
    }
    table.stack th.cls {
      padding-bottom: var(--s-1);
    }
    table.stack td {
      display: grid;
      grid-template-columns: 112px minmax(0, 1fr);
      gap: var(--s-3);
    }
    table.stack td::before {
      content: attr(data-label);
      color: var(--text-2);
      font-size: var(--t-meta);
    }
    table.stack tbody tr:hover td {
      background: transparent;
    }
  }
</style>
