<script lang="ts">
  import { reviewOffer, type OfferCopyFinding } from "$lib/api";
  import { tick } from "svelte";
  import { router } from "$lib/router.svelte";
  import { dateTime, pathOf } from "$lib/format";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { decisionLabel, offerCsv } from "./offer-review";

  let { finding, reload }: { finding: OfferCopyFinding; reload: () => void } = $props();
  const rows = $derived(finding.reviews ?? []);
  const remaining = $derived(rows.filter(r => !r.latest?.current || r.latest.decision === "unresolved"));
  let pageId = $derived(router.query.offer ?? "");
  const row = $derived(pageId ? rows.find(r => r.pageId === pageId) : remaining[0] ?? rows[0]);
  let open = $derived(!!router.query.offer);
  let selector = $state<HTMLSelectElement>();
  $effect(() => {
    if (router.query.offer && selector && open) {
      const control = selector;
      void tick().then(() => { if (control.isConnected) control.focus(); });
    }
  });
  let decision = $state<"valid" | "expired" | "unresolved" | "">("");
  let note = $state("");
  let busy = $state(false);
  let result = $state("");
  let error = $state<unknown>(null);

  $effect(() => {
    // A recrawl or another tab can invalidate what the operator was looking at.
    void row?.evidenceHash;
    void row?.latest?.id;
    decision = "";
    note = "";
  });
  function download() {
    const href = URL.createObjectURL(new Blob([offerCsv(finding)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = href;
    link.download = "offer-review.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
  async function save() {
    if (!row || !decision || !note.trim() || busy) return;
    busy = true;
    result = "";
    error = null;
    const selected = row;
    pageId = selected.pageId;
    try {
      await reviewOffer(finding.workspaceId, { pageId, evidenceHash: selected.evidenceHash,
        previousId: selected.latest?.id ?? null, decision, note: note.trim() });
      result = "Review saved for " + pathOf(selected.url);
      note = "";
      decision = "";
      reload();
    } catch (err) {
      error = err;
    } finally {
      busy = false;
    }
  }
</script>

<div class="review">
  <div class="actions">
    <Button variant="primary" aria-expanded={open} onclick={() => open = !open}>{open ? "Hide review" : "Review offers"}</Button>
    <Button onclick={download}>Export CSV</Button>
    <span>{remaining.length} of {rows.length} awaiting a decision</span>
  </div>
  {#if open && !row}
    <p role="status">This page is no longer in the current offer findings.</p>
    <Button onclick={() => { router.setQuery({ offer: null }); pageId = ""; open = true; }}>Browse other offers</Button>
  {:else if open && row}
    <form onsubmit={event => { event.preventDefault(); void save(); }}>
      <label>Page to check
        <select bind:this={selector} value={row.pageId} disabled={busy} onchange={event => { pageId = event.currentTarget.value; router.setQuery({ offer: pageId }); result = ""; error = null; }}>
          {#each rows as item (item.pageId)}
            <option value={item.pageId}>{decisionLabel(item)} · {pathOf(item.url)}</option>
          {/each}
        </select>
      </label>
      <div>
        <h4><ExternalLink href={row.url}>{pathOf(row.url)}</ExternalLink></h4>
        <p>Crawled {dateTime(row.crawledAt)}</p>
        {#each [...new Set(row.excerpts.map(e => e.sentence))] as excerpt}
          <blockquote>{excerpt}</blockquote>
        {/each}
      </div>
      <div>
        <h4>Pricing evidence</h4>
        {#each finding.pricingCrawls ?? [] as p}
          <p><ExternalLink href={p.url}>{pathOf(p.url)}</ExternalLink> · Crawled {dateTime(p.crawledAt)}</p>
        {/each}
        {#each row.excerpts as item}
          <p><strong>{item.offer}</strong> · {item.reference.length ? "Reference lists " + item.reference.join(", ") : "No matching terms found"}</p>
        {/each}
        <details>
          <summary>Read pricing quotes</summary>
          {#each finding.pricing.evidence as proof}<blockquote>{proof.text} <ExternalLink href={proof.url}>{pathOf(proof.url)}</ExternalLink></blockquote>{/each}
        </details>
      </div>
      {#if row.latest}
        <p class="last"><strong>{row.latest.current ? "Last review" : "Evidence changed. Review again."}</strong>
          {row.latest.decision} · {dateTime(row.latest.at)}<br />{row.latest.note}</p>
      {/if}
      <label>Decision for these offers
        <select bind:value={decision} disabled={busy}>
          <option value="">Choose a decision</option><option value="valid">Valid</option>
          <option value="expired">Expired</option><option value="unresolved">Unresolved</option>
        </select>
      </label>
      <label>Source or reason
        <textarea required maxlength="500" rows="2" bind:value={note} disabled={busy} placeholder="Who confirmed the terms, or what needs checking?"></textarea>
      </label>
      <p>This records your review. The page and its locks stay unchanged.</p>
      <div class="actions">
        <Button type="submit" {busy} disabled={!decision || !note.trim()}>Save review</Button>
        {#if result}<span role="status">{result}</span>{/if}
      </div>
      {#if error}<ErrorNotice {error} retry={reload} />{/if}
    </form>
  {/if}
</div>

<style>
  .review { min-width: 0; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
  .actions span, p { color: var(--text-2); font-size: var(--t-meta); overflow-wrap: anywhere; }
  form, label { display: grid; gap: var(--s-2); grid-template-columns: minmax(0,1fr); }
  form { border-top: 1px solid var(--line); padding-block: var(--s-4); margin-top: var(--s-4); gap: var(--s-4); overflow-wrap: anywhere; }
  select, textarea { width: 100%; min-width: 0; min-height: 44px; }
  h4 { margin-bottom: var(--s-1); }
  summary { cursor: pointer; margin-top: var(--s-2); }
  blockquote, .last { margin: var(--s-2) 0 0; padding-left: var(--s-3); border-left: 2px solid var(--signal); line-height: var(--lh-read); }
</style>
