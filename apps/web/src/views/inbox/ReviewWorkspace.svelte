<script lang="ts">
  import type { HunkReviewStatus } from "@maintouch/shared";
  import { tick, untrack } from "svelte";
  import { ApiError, bulkApprove, errorMessage, getRun, reviewHunk, type BulkApproveResult, type HunkView } from "$lib/api";
  import { humanize, plural, relTime, usd } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip, { type PixelCell } from "$lib/ui/PixelStrip.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import GatePanel from "./GatePanel.svelte";
  import HunkCard from "./HunkCard.svelte";
  import { andList, coalesce, displayTitle, nextUndecided, priorityLabel, REJECTION_LABELS, reasonText, runGate, sentence, whyLine } from "./logic";
  import PublicationList from "./PublicationList.svelte";
  import PublishModal from "./PublishModal.svelte";
  import RejectRunModal from "./RejectRunModal.svelte";
  import RunDetails from "./RunDetails.svelte";
  import WhyThisPage from "./WhyThisPage.svelte";

  /**
   * One run under review, decision first (DESIGN_PLAN.md §1, research-products.md "Run review"): the page and one line
   * on why, a sticky decision bar with progress, the gate (blockers first), the edits, then the evidence folded away.
   * Keyed by run id in the parent, so switching runs resets every form and result.
   */
  let {
    runId,
    narrow,
    backHref = null,
    focusOnLoad = false,
    onfocused,
    onchanged,
  }: {
    runId: string;
    /** ≤899px: list-then-detail, the decision bar sticks to the bottom above the tab bar. */
    narrow: boolean;
    backHref?: string | null;
    /** Move focus into the review once it loads (the queue's Enter). */
    focusOnLoad?: boolean;
    onfocused?: () => void;
    /** Something the user did here changed the run (the queue regroups it). */
    onchanged: () => void;
  } = $props();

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

  /* ---------------- statuses: the server's, or ours while a decision settles ---------------- */

  // Approve is optimistic (R2): the status flips at once, the request runs behind it, an error reverts it on the card.
  let overrides = $state<Record<string, { status: HunkReviewStatus; settled: boolean }>>({});
  $effect(() => {
    void detail.data;
    untrack(() => {
      for (const [id, o] of Object.entries(overrides)) if (o.settled) delete overrides[id];
    });
  });

  // A run id from another workspace (a stale or hand-edited link) is never reviewable here: deciding on it would
  // change a workspace the person isn't looking at.
  const foreign = $derived(!!detail.data && !!workspace.id && detail.data.run.workspaceId !== workspace.id);
  const d = $derived(foreign ? undefined : detail.data);
  const hunks = $derived(d ? [...d.hunks].sort((a, b) => a.ordinal - b.ordinal) : []);
  const statusOf = (h: Pick<HunkView, "id" | "reviewStatus">): HunkReviewStatus => overrides[h.id]?.status ?? h.reviewStatus;
  const statuses = $derived(hunks.map(statusOf));
  const canReview = $derived(d?.run.state === "awaiting_approval");
  const decided = $derived(statuses.filter((s) => s !== "pending").length);
  const pending = $derived(hunks.length - decided);
  const shipping = $derived(statuses.filter((s) => s === "approved" || s === "edited").length);
  const blockedPending = $derived(hunks.filter((h) => statusOf(h) === "pending" && !h.approvalEligibility.eligible).length);
  const gate = $derived(
    d
      ? runGate({
          hunks: hunks.map((h) => ({ ...h, reviewStatus: statusOf(h) })),
          page: d.page,
          approvalError: d.approval.error,
          evaluation: d.eval,
        })
      : null,
  );
  const why = $derived(d ? whyLine(d.priority.breakdown, workspace.current?.name ?? "the brand") : null);
  const latestPub = $derived(d?.publications[0] ?? null);
  const rejectedAs = $derived(andList([...new Set(hunks.flatMap((h) => (h.rejectionReason ? [REJECTION_LABELS[h.rejectionReason].toLowerCase()] : [])))]));

  function refreshAfterOwn() {
    detail.load();
    onchanged();
  }

  async function approveHunk(h: HunkView): Promise<void> {
    overrides[h.id] = { status: "approved", settled: false };
    try {
      await reviewHunk(runId, h.id, { action: "approve" });
      overrides[h.id] = { status: "approved", settled: true };
      refreshAfterOwn();
    } catch (err) {
      delete overrides[h.id];
      throw err;
    }
  }

  function reviewed(h: HunkView, status: HunkReviewStatus) {
    overrides[h.id] = { status, settled: true };
    refreshAfterOwn();
  }

  /* ---------------- focus flow (premium #9: after a decision, the next undecided edit) ---------------- */

  let titleEl = $state<HTMLElement | null>(null);

  function focusCard(index: number) {
    const el = document.getElementById(`hunk-${hunks[index]?.id}`);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "start", behavior: "auto" });
  }

  function focusNext(fromIndex: number) {
    const i = nextUndecided(statuses, fromIndex);
    if (i !== null) focusCard(i);
    else document.querySelector<HTMLElement>('[data-testid="publish-open"]')?.focus();
  }

  $effect(() => {
    if (!focusOnLoad || !d) return;
    untrack(() => {
      tick().then(() => {
        // On a phone the run replaces the list: start at its title so the page and the way back stay in view.
        const first = narrow ? -1 : statuses.indexOf("pending");
        if (first >= 0) focusCard(first);
        else titleEl?.focus({ preventScroll: true });
        onfocused?.();
      });
    });
  });

  /* ---------------- bulk approve: the one authored success moment ---------------- */

  let override = $state(false);
  let bulkBusy = $state(false);
  let bulkError = $state<unknown>(null);
  let bulkResult = $state<BulkApproveResult | null>(null);
  let flash = $state(false);
  const bulkIds = $derived(d ? d.approval.bulkApprovableHunkIds.filter((id) => statusOf({ id, reviewStatus: "pending" }) === "pending") : []);
  const bulkCount = $derived(override ? pending : bulkIds.length);
  const position = (id: string) => hunks.findIndex((h) => h.id === id) + 1;

  async function doBulk() {
    if (bulkBusy || bulkCount === 0) return;
    bulkBusy = true;
    bulkError = null;
    try {
      const res = await bulkApprove(runId, override ? { override: true } : {});
      // Flip the edit pixels signal → ok, left to right (≤5 items, 40ms apart), then refetch.
      flash = true;
      for (const id of res.approved) overrides[id] = { status: "approved", settled: true };
      bulkResult = res;
      const n = res.approved.length;
      toast.push({
        tone: "ok",
        title: `${plural(n, "edit")} approved${res.refused.length ? `, ${res.refused.length} blocked` : ""}${res.overridden.length ? `, ${res.overridden.length} by override` : ""}`,
      });
      override = false;
      refreshAfterOwn();
      setTimeout(() => (flash = false), 700);
    } catch (err) {
      bulkError = err;
    } finally {
      bulkBusy = false;
    }
  }

  /* ---------------- run-level dialogs ---------------- */

  let publishOpen = $state(false);
  let rejectOpen = $state(false);

  const editCells = $derived<PixelCell[]>(
    hunks.map((h, i) => {
      const s = statuses[i]!;
      return {
        id: h.id,
        tone: s === "pending" ? (canReview ? "signal" : "idle") : s === "rejected" ? "bad" : "ok",
        label: `Edit ${i + 1}: ${s}`,
      };
    }),
  );

  function onKey(e: KeyboardEvent) {
    // Shift+A approves every eligible edit (Graphite's "approve all"). Off while typing or with a dialog open.
    if (!canReview || e.key !== "A" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    doBulk();
  }
</script>

<svelte:window onkeydown={onKey} />

{#snippet bar()}
  {#if d}
    <div class="bar" class:bottom={narrow} role="group" aria-label="Run decision">
      <div class="progress" data-testid="run-state" data-state={d.run.state}>
        {#if hunks.length}
          <PixelStrip
            size="sm"
            cells={editCells}
            stagger={flash && hunks.length <= 5}
            label="{decided} of {hunks.length} edits decided: {shipping} approved, {statuses.filter((s) => s === 'rejected').length} rejected, {pending} pending"
          />
        {/if}
        <p>
          {#if canReview}
            <strong class="num">{decided} of {plural(hunks.length, "edit")}</strong> decided{#if pending === 0 && shipping > 0}<span class="muted">, {shipping} ready to publish</span>{/if}
          {:else if d.run.state === "publishing"}
            <strong>Publishing</strong> <span class="muted">the approved edits</span>
          {:else if d.run.state === "published"}
            <strong class="ok-text">Published</strong>
            <span class="muted">{latestPub?.publishedAt ? relTime(latestPub.publishedAt) : ""}{latestPub?.status === "rolled_back" ? `, rolled back ${relTime(latestPub.rolledBackAt)}` : ""}</span>
          {:else if d.run.state === "rejected"}
            <strong class="bad-text">Rejected</strong>
            <span class="muted">{d.run.reviewedAt ? relTime(d.run.reviewedAt) : ""}{d.run.reviewNote ? `: “${d.run.reviewNote}”` : ""}</span>
          {:else if d.run.state === "failed"}
            <strong class="bad-text">Failed</strong>{#if d.run.error}<span class="muted">: {d.run.error}</span>{/if}
          {:else}
            <span class="muted">{humanize(d.run.state)}. Review opens when the run reaches awaiting approval.</span>
          {/if}
        </p>
      </div>
      <div class="buttons">
        {#if canReview && pending > 0}
          <Button
            variant="primary"
            busy={bulkBusy}
            disabled={bulkCount === 0}
            data-testid="bulk-approve"
            title={bulkCount === 0
              ? "No pending edit passes the gate. Edit or reject the blocked ones, or override the gate."
              : override
                ? "Approves every pending edit, including the ones the gate blocks (Shift+A)"
                : "Approves the pending edits that pass the gate (Shift+A)"}
            aria-keyshortcuts="Shift+A"
            onclick={doBulk}
          >
            {bulkCount === 0 ? "Nothing can ship yet" : `Approve ${plural(bulkCount, "edit")}`}
          </Button>
        {/if}
        {#if canReview || d.run.state === "publishing" || d.run.state === "published"}
          <Button
              variant={canReview && pending === 0 && shipping > 0 ? "primary" : "secondary"}
              data-testid="publish-open"
              title="Preview what ships and choose where to publish"
              onclick={() => (publishOpen = true)}
            >
              {canReview ? "Publish…" : "Publish again…"}
            </Button>
        {/if}
        {#if canReview}
          <Button variant="danger" data-testid="reject-run-open" aria-haspopup="dialog" onclick={() => (rejectOpen = true)}>Reject run…</Button>
        {/if}
      </div>
    </div>
  {/if}
{/snippet}

{#if (detail.error && !d) || foreign}
  <div class="pad">
    {#if foreign || (detail.error instanceof ApiError && detail.error.status === 404)}
      <EmptyState title="This run isn't in this workspace.">
        It may belong to another workspace or have been removed. {#if backHref}<a href={backHref}>Back to the queue</a>{:else}Pick another run from the queue.{/if}
      </EmptyState>
    {:else}
      <ErrorNotice error={detail.error} retry={detail.load} />
    {/if}
  </div>
{:else if !d || !gate}
  <div class="pad"><Loading label="Loading the run" lines={6} /></div>
{:else}
  {@const report = d.draft.invariantReports.final ?? d.eval?.invariantReport ?? null}
  <article class="review marked" data-testid="review-workspace" data-run-id={d.run.id} data-state={d.run.state} aria-labelledby="run-title">
    {#if backHref}<a class="back" href={backHref}><span aria-hidden="true">‹</span> Back to queue</a>{/if}

    <header class="identity">
      <p class="path">
        <span class="page-path">{d.page.path}</span>
        <ExternalLink href={d.page.url}>Open the live page</ExternalLink>
      </p>
      <h1 id="run-title" class="display" tabindex="-1" bind:this={titleEl}>{displayTitle(d.page.title)}</h1>
      <p class="why-line">
        <span class="k">Why this page</span>
        {#if why}{why}. <span class="muted">{priorityLabel(d.priority.score)}.</span>{:else if d.draft.summary}{d.draft.summary}{:else}No priority signals were recorded for this run.{/if}
      </p>
    </header>

    {#if detail.error}<ErrorNotice error={detail.error} retry={detail.load} />{/if}

    {#if !narrow}{@render bar()}{/if}

    {#if bulkError}
      <div class="api-error" role="alert">
        <p>Couldn't approve in bulk: {sentence(errorMessage(bulkError))}. Nothing was changed; try again.</p>
      </div>
    {/if}
    {#if bulkResult}
      <div class="bulk-result" data-testid="bulk-result" role="status">
        <p>
          <strong>{plural(bulkResult.approved.length, "edit")} approved.</strong>
          {#if bulkResult.refused.length}{plural(bulkResult.refused.length, "blocked edit")} {bulkResult.refused.length === 1 ? "is" : "are"} left for you.{/if}
        </p>
        {#if bulkResult.overridden.length || bulkResult.refused.length}
          <ul>
            {#each bulkResult.overridden as o (o.hunkId)}
              <li>
                <button type="button" class="jump" onclick={() => focusCard(position(o.hunkId) - 1)}>Edit {position(o.hunkId)}</button> approved over the gate: {o.reasons
                  .map(reasonText)
                  .join("; ")
                  .toLowerCase()}.
              </li>
            {/each}
            {#each bulkResult.refused as r (r.hunkId)}
              <li>
                <button type="button" class="jump" onclick={() => focusCard(position(r.hunkId) - 1)}>Edit {position(r.hunkId)}</button> still blocked: {r.reasons
                  .map(reasonText)
                  .join("; ")
                  .toLowerCase()}.
              </li>
            {/each}
          </ul>
        {/if}
        <button type="button" class="dismiss" onclick={() => (bulkResult = null)}>Dismiss</button>
      </div>
    {/if}

    {#if canReview}
      <GatePanel {gate} {blockedPending} {canReview} bind:override onjump={(n) => focusCard(n - 1)} />
    {:else if d.run.state === "rejected" && hunks.some((h) => h.rejectionReason)}
      <p class="muted">
        Rejected as {rejectedAs}.
      </p>
    {/if}

    {#if d.publications.length}
      <PublicationList detail={d} onchanged={refreshAfterOwn} />
    {/if}

    <section class="edits" aria-labelledby="edits-h">
      <h2 id="edits-h" class="visually-hidden">Edits</h2>
      {#if hunks.length === 0}
        <p class="muted">This run proposed no edits.</p>
      {/if}
      {#each hunks as h, i (h.id)}
        <HunkCard
          hunk={h}
          runId={d.run.id}
          position={i + 1}
          total={hunks.length}
          status={statuses[i]!}
          {canReview}
          {report}
          onapprove={() => approveHunk(h)}
          onreviewed={(s) => reviewed(h, s)}
          ondecided={() => focusNext(i)}
        />
      {/each}
    </section>

    <div class="folds">
      <Disclosure title="Why this page">
        {#snippet summary()}{priorityLabel(d.priority.score)}, signals, queries and AI-answer prompts{/snippet}
        <WhyThisPage detail={d} />
      </Disclosure>
      <Disclosure title="Run details">
        {#snippet summary()}{usd(d.cost.totalUsd)} in LLM cost{#if d.eval}, judge score {d.eval.overallScore.toFixed(2)} of 5{/if}{#if d.run.draftModel}, drafted by {d.run.draftModel}{/if}{/snippet}
        <RunDetails detail={d} />
      </Disclosure>
    </div>

    {#if narrow}{@render bar()}{/if}
  </article>

  {#if publishOpen}
    <PublishModal bind:open={publishOpen} detail={d} onchanged={refreshAfterOwn} />
  {/if}
  {#if canReview}
    <RejectRunModal bind:open={rejectOpen} detail={d} onchanged={refreshAfterOwn} />
  {/if}
{/if}


<style>
  .pad {
    padding: var(--s-6);
  }
  .review {
    display: grid;
    gap: var(--s-4);
    max-width: 920px;
    padding: var(--s-6) var(--s-7) var(--s-8);
    min-width: 0;
  }
  .back {
    justify-self: start;
    display: inline-flex;
    align-items: center;
    gap: var(--s-1);
    min-height: 44px;
    font-weight: 500;
  }
  .identity {
    display: grid;
    gap: var(--s-1);
    min-width: 0;
  }
  /* Corner marks frame the surface you're deciding on (DESIGN_PLAN.md §6), inside the pane's padding. */
  .review.marked::before,
  .review.marked::after {
    top: var(--s-3);
  }
  .review.marked::before {
    left: var(--s-3);
  }
  .review.marked::after {
    right: var(--s-3);
  }
  .path {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--s-1) var(--s-3);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    min-width: 0;
  }
  .page-path {
    overflow-wrap: anywhere;
  }
  h1 {
    max-width: 30ch;
    text-wrap: balance;
  }
  /* A focus target for screen readers when a run opens, not a control: no ring. */
  h1:focus {
    outline: none;
  }
  .why-line {
    max-width: var(--measure);
    color: var(--ink);
  }
  .k {
    font-weight: 600;
    margin-right: var(--s-1);
  }
  .muted {
    color: var(--text-2);
  }
  .ok-text {
    color: var(--ok);
  }
  .bad-text {
    color: var(--bad);
  }

  /* The decision bar: sticky so progress and the run's actions never scroll away. */
  .bar {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-2) var(--s-4);
    margin: 0 calc(-1 * var(--s-3));
    padding: var(--s-2) var(--s-3);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    box-shadow: var(--z-1);
  }
  .bar.bottom {
    top: auto;
    bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + var(--s-2));
    margin: 0;
    box-shadow: var(--z-2);
  }
  .progress {
    display: flex;
    align-items: center;
    gap: var(--s-2) var(--s-3);
    min-width: 0;
  }
  .progress p {
    min-width: 0;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
  }

  .bulk-result,
  .api-error {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-3) var(--s-4);
    border-radius: var(--r-2);
  }
  .bulk-result {
    background: var(--surface);
    border: 1px solid var(--ok-line);
  }
  .bulk-result ul {
    margin: 0;
    padding-left: var(--s-5);
    color: var(--text-2);
  }
  .api-error {
    background: var(--bad-tint);
    border: 1px solid var(--bad-line);
    color: var(--bad);
  }
  .jump,
  .dismiss {
    border: 0;
    background: none;
    padding: 0;
    color: var(--ink);
    font-weight: 600;
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  .dismiss {
    justify-self: start;
    font-weight: 400;
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .edits {
    display: grid;
    gap: var(--s-4);
    min-width: 0;
  }
  .folds {
    margin-top: var(--s-2);
    border-bottom: 1px solid var(--line);
  }

  @media (max-width: 1279px) {
    .review {
      padding: var(--s-5) var(--s-6) var(--s-8);
    }
  }
  @media (max-width: 899px) {
    .review {
      padding: var(--s-2) var(--s-4) var(--s-4);
      gap: var(--s-3);
    }
    .review.marked::before,
    .review.marked::after {
      top: var(--s-1);
    }
    .review.marked::before {
      left: var(--s-1);
    }
    .review.marked::after {
      right: var(--s-1);
    }
    .bar {
      gap: var(--s-2);
    }
    .progress {
      width: 100%;
    }
    .buttons {
      width: 100%;
    }
    .buttons :global(.btn) {
      flex: 1 1 auto;
    }
  }
</style>
