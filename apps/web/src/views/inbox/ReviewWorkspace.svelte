<script lang="ts">
  import { getRun } from "$lib/api";
  import { humanize, pct, relTime, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { live } from "$lib/sse.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import ActionBar from "./ActionBar.svelte";
  import EvidenceBanner from "./EvidenceBanner.svelte";
  import HunkCard from "./HunkCard.svelte";
  import { coalesce, sentence } from "./logic";
  import PublicationList from "./PublicationList.svelte";

  /** One run under review. Keyed by run id in the parent, so switching runs resets every form and result. */
  let { runId, onchanged }: { runId: string; onchanged: () => void } = $props();

  const detail = resource((signal) => getRun(runId, signal));
  $effect(() => {
    detail.load();
  });

  // Live: anything that touches this run (or a reconnect) refetches the detail, coalesced across bursts.
  const refresh = coalesce(() => detail.load(), 120);
  $effect(() =>
    live.subscribe(["run.state", "run.step", "hunk.reviewed", "publication", "rollback"], (e) => {
      if (!e || ("runId" in e && e.runId === runId)) refresh();
    }),
  );
  $effect(() => () => refresh.cancel());

  function changed() {
    detail.load();
    onchanged();
  }
</script>

{#if detail.error && !detail.data}
  <div class="pad"><ErrorNotice error={detail.error} retry={detail.load} /></div>
{:else if !detail.data}
  <div class="pad"><Loading label="Loading the run" lines={6} /></div>
{:else}
  {@const d = detail.data}
  {@const ev = d.eval}
  {@const report = d.draft.invariantReports.final ?? ev?.invariantReport ?? null}
  <article class="workspace" data-testid="review-workspace" data-run-id={d.run.id} data-state={d.run.state} aria-labelledby="run-title">
    {#if detail.error}
      <ErrorNotice error={detail.error} retry={detail.load} />
    {/if}

    <header class="headline">
      <p class="kicker small">
        <span>{humanize(d.run.state)}</span>
        <span class="faint">·</span>
        <span>{d.run.trigger === "m1_eval" ? "Eval batch" : humanize(d.run.trigger)} run, started {relTime(d.run.startedAt ?? d.run.createdAt)}</span>
        {#if d.run.draftModel}<span class="faint">·</span><span>drafted by <span class="mono">{d.run.draftModel}</span></span>{/if}
      </p>
      <h1 id="run-title" class="display">{d.page.title}</h1>
      <p class="path">
        <span class="mono">{d.page.path}</span>
        <ExternalLink href={d.page.url}>View the live page</ExternalLink>
      </p>

      <dl class="facts">
        <div>
          <dt>Eval</dt>
          <dd>
            {#if ev}
              <Badge tone={ev.passed ? "ok" : "bad"} title={ev.gateReasons.join("; ")}>
                <span class="num">{ev.overallScore.toFixed(2)}</span> of 5 · {ev.passed ? "pass" : "fail"}
              </Badge>
            {:else}
              <span class="muted">Not evaluated</span>
            {/if}
          </dd>
        </div>
        <div>
          <dt>Claims</dt>
          <dd class="small seplist">
            <span class="ok-text">{d.claimSummary.verified} verified</span>
            {#if d.claimSummary.needs_review}<span class="warn-text">{d.claimSummary.needs_review} need review</span>{/if}
            {#if d.claimSummary.ungrounded}<span class="bad-text">{d.claimSummary.ungrounded} ungrounded</span>{/if}
          </dd>
        </div>
        {#if d.draft.diffStats}
          <div>
            <dt>Page changed</dt>
            <dd class="num">{pct(d.draft.diffStats.ratio, 1)}</dd>
          </div>
        {/if}
        <div>
          <dt>LLM cost</dt>
          <dd class="num" title={d.cost.byPurpose.map((p) => `${p.purpose}: ${usd(p.costUsd)}`).join("\n")}>
            {usd(d.cost.totalUsd)}{#if d.cost.costIsEstimate}<span class="faint">{" est."}</span>{/if}
          </dd>
        </div>
      </dl>

      {#if ev && !ev.passed && ev.gateReasons.length}
        <p class="small gate-reasons">Eval gate: {ev.gateReasons.map(sentence).join("; ")}</p>
      {/if}
      {#if d.page.snapshotChangedSinceRun}
        <p class="small flag bad">The live page changed after this draft was written. Publishing will refuse a stale snapshot; start a new refresh instead.</p>
      {/if}
      {#if d.page.locked}
        <p class="small flag bad">This page is locked. Changes to it need an owner's sign-off.</p>
      {/if}
      {#if d.approval.error}
        <p class="small flag bad">The live gate re-check could not run ({d.approval.error}), so every hunk reads as blocked.</p>
      {/if}
    </header>

    <EvidenceBanner detail={d} />

    <ActionBar detail={d} onchanged={changed} />

    {#if d.publications.length}
      <PublicationList publications={d.publications} />
    {/if}

    <section class="hunks" aria-labelledby="hunks-h">
      <h2 id="hunks-h">Changes <span class="num muted">{d.hunks.length}</span></h2>
      {#if d.hunks.length === 0}
        <p class="muted">This run proposed no changes.</p>
      {/if}
      {#each d.hunks as h (h.id)}
        <HunkCard hunk={h} runId={d.run.id} canReview={d.run.state === "awaiting_approval"} {report} onchanged={changed} />
      {/each}
    </section>
  </article>
{/if}

<style>
  .pad {
    padding: var(--s-6);
  }
  .workspace {
    display: grid;
    gap: var(--s-4);
    padding: var(--s-5) var(--s-6) var(--s-8);
    max-width: 980px;
  }
  .headline {
    display: grid;
    gap: var(--s-2);
  }
  .kicker {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    color: var(--graphite);
  }
  h1 {
    font-size: 1.875rem;
    line-height: 1.2;
    max-width: 30ch;
    text-wrap: balance;
  }
  .path {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-3);
    align-items: baseline;
    font-size: var(--t-sm);
  }
  .path .mono {
    color: var(--graphite);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-6);
    margin: var(--s-2) 0 0;
  }
  .facts dt {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .facts dd {
    margin: 2px 0 0;
  }
  .seplist {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
  }
  .seplist > :global(* + *)::before {
    content: "·";
    margin-right: var(--s-2);
    color: var(--faint);
  }
  .gate-reasons {
    color: var(--graphite);
  }
  .flag {
    padding: var(--s-2) var(--s-3);
    border-radius: var(--r-sm);
  }
  .flag.bad {
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
  }
  .hunks {
    display: grid;
    gap: var(--s-4);
    margin-top: var(--s-2);
  }
  .hunks h2 {
    font-size: var(--t-md);
  }
  .ok-text {
    color: var(--ok);
  }
  .warn-text {
    color: var(--warn);
  }
  .bad-text {
    color: var(--bad);
  }
</style>
