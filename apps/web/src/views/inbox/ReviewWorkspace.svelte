<script lang="ts">
  import type { HunkReviewStatus } from "@maintouch/shared";
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { ApiError, bulkApprove, errorMessage, findWorkspaceRun, getRun, reviewHunk, type BulkApproveResult, type HunkView, type ReviewConfirmation } from "$lib/api";
  import { humanize, plural, relTime, usd } from "$lib/format";
  import { router } from "$lib/router.svelte";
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
  import SourceCheck from "./SourceCheck.svelte";
  import GatePanel from "./GatePanel.svelte";
  import RecordedAssessment from "./RecordedAssessment.svelte";
  import FailedRun from "./FailedRun.svelte";
  import SearchComparison from "./SearchComparison.svelte";
  import HunkCard from "./HunkCard.svelte";
  import { publicationLabel, andList, coalesce, displayTitle, nextUndecided, priorityLabel, REJECTION_LABELS, reasonText, runGate, sentence, whyLine } from "./logic";
  import PublicationList from "./PublicationList.svelte";
  import PublishModal from "./PublishModal.svelte";
  import ReviewFileModal from "./ReviewFileModal.svelte";
  import RejectRunModal from "./RejectRunModal.svelte";
  import RunDetails from "./RunDetails.svelte";
  import WhyThisPage from "./WhyThisPage.svelte";

  /**
   * Begin with the page and its checks. The decision bar precedes the edits on a wide screen.
   * On a phone, show one edit and its evidence before offering the run actions.
   * Keyed by run id in the parent, so switching runs resets every form and result.
   */
  let {
    runId,
    listed,
    readOnly = false,
    narrow,
    backHref = null,
    focusOnLoad = false,
    onfocused,
    onchanged,
  }: {
    runId: string;
    listed: boolean;
    readOnly?: boolean;
    /** ≤899px: list-then-detail with the decision bar after the active edit. */
    narrow: boolean;
    backHref?: string | null;
    /** Move focus into the review once it loads (the queue's Enter). */
    focusOnLoad?: boolean;
    onfocused?: () => void;
    /** Something the user did here changed the run (the queue regroups it). */
    onchanged: () => void;
  } = $props();

  const detail = resource(async (signal) => {
    const id = runId;
    const ws = workspace.id;
    if (!ws || (!listed && !await findWorkspaceRun(ws, id, signal))) {
      throw new ApiError(404, "run_not_found", "This run is unavailable for this website.");
    }
    return getRun(id, signal);
  });
  $effect(() => {
    detail.load();
  });

  // A lost response can mean either a failed write or a saved change. A fresh read resolves it.
  let checkingDecision = $state(false);
  function checkDecision() {
    checkingDecision = true;
    void detail.load();
  }

  const forms = new SvelteSet<number>();
  function registerForm(position: number) {
    forms.add(position);
    return () => { forms.delete(position); };
  }
  const firstOpen = $derived(forms.values().next().value);

  // Live: anything that touches this run (or a reconnect) refetches the detail, coalesced across bursts.
  const refresh = coalesce(() => detail.load(), 120);
  $effect(() =>
    live.subscribe(["run.created", "run.state", "run.step", "hunk.reviewed", "brand.changed", "rule.decided", "offer.reviewed", "crawl", "publication", "rollback"], (e) => {
      if (e?.type === "run.created" && e.pageId === detail.data?.run.pageId) return refresh();
      if (e?.type === "run.state" && e.runId === detail.data?.page.activeRunId) return refresh();
      if (!e || (e.type === "offer.reviewed" && e.pageId === detail.data?.run.pageId) || (e.type === "crawl" && e.status !== "started") || e.type === "brand.changed" || e.type === "rule.decided" || ("runId" in e && e.runId === runId)) refresh();
    }),
  );
  $effect(() => () => refresh.cancel());

  /* ---------------- statuses: the server's, or ours while a decision settles ---------------- */

  // Approve is optimistic (R2): the status flips at once, the request runs behind it, an error reverts it on the card.
  let overrides = $state<Record<string, { status: HunkReviewStatus; settled: boolean }>>({});
  $effect(() => {
    if (detail.data) checkingDecision = false;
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
  const decisionPending = $derived(checkingDecision || Object.values(overrides).some(o => !o.settled));
  const runActionsBlocked = $derived(firstOpen !== undefined || decisionPending || !!detail.error);
  const targetFailure = $derived(!readOnly && d?.run.state === "awaiting_approval" ? d.page.latestFetchFailure : null);
  const canReview = $derived(!readOnly && !targetFailure && d?.run.state === "awaiting_approval");
  const decided = $derived(statuses.filter((s) => s === "approved" || s === "rejected").length);
  const pending = $derived(hunks.length - decided);
  const delivery = $derived(d?.run.state === "publishing" || d?.run.state === "published");
  const stale = $derived(canReview && (!!d?.page.snapshotChangedSinceRun || d?.run.baseContentHash === null));
  const github = $derived(workspace.current?.github);
  const needsSignoff = $derived(hunks.some(h => h.exception?.required && statusOf(h) === "approved"));
  const retiredApproved = $derived(hunks.some(h => h.approvalEligibility.retiredFact && statusOf(h) === "approved"));
  const shipping = $derived(statuses.filter((s) => s === "approved").length);
  const blockedPending = $derived(hunks.filter((h) => statusOf(h) === "edited" || (statusOf(h) === "pending" && !h.approvalEligibility.eligible)).length);
  const gate = $derived(
    d
      ? runGate({
          hunks: hunks.map((h) => ({ ...h, reviewStatus: statusOf(h) })),
          page: { ...d.page, snapshotChangedSinceRun: stale },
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

  async function approveHunk(h: HunkView, confirmation?: ReviewConfirmation): Promise<void> {
    overrides[h.id] = { status: "approved", settled: false };
    try {
      await reviewHunk(runId, h.id, { action: "approve", editedText: h.editedText ?? undefined, reviewVersion: h.reviewVersion, confirmation });
      overrides[h.id] = { status: "approved", settled: true };
      refreshAfterOwn();
    } catch (err) {
      delete overrides[h.id];
      if (err instanceof ApiError && (err.status === 409 || err.isNetwork || err.status >= 500)) checkDecision();
      throw err;
    }
  }

  function reviewed(h: HunkView, status: HunkReviewStatus) {
    overrides[h.id] = { status, settled: true };
    refreshAfterOwn();
  }

  /* ---------------- focus flow (premium #9: after a decision, the next undecided edit) ---------------- */

  let titleEl = $state<HTMLElement | null>(null);

  let currentEdit = $state(0);
  let focused = $state<boolean | null>(null);
  const single = $derived(focused ?? narrow);
  async function focusCard(index: number) {
    currentEdit = index;
    await tick();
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
        const first = narrow ? -1 : statuses.findIndex((s) => s === "pending" || s === "edited");
        if (first >= 0) focusCard(first);
        else titleEl?.focus({ preventScroll: true });
        onfocused?.();
      });
    });
  });

  /* ---------------- bulk approve: the one authored success moment ---------------- */

  let bulkBusy = $state(false);
  let bulkError = $state<unknown>(null);
  let bulkResult = $state<BulkApproveResult | null>(null);
  let flash = $state(false);
  const bulkIds = $derived(d ? d.approval.bulkApprovableHunkIds.filter((id) => statusOf({ id, reviewStatus: "pending" }) === "pending") : []);
  const bulkCount = $derived(stale ? 0 : bulkIds.length);
  const position = (id: string) => hunks.findIndex((h) => h.id === id) + 1;

  async function doBulk() {
    if (runActionsBlocked || bulkBusy || bulkCount === 0) return;
    bulkBusy = true;
    bulkError = null;
    try {
      const res = await bulkApprove(runId, { hunkIds: bulkIds });
      // Flip the edit pixels signal → ok, left to right (≤5 items, 40ms apart), then refetch.
      flash = true;
      for (const id of res.approved) overrides[id] = { status: "approved", settled: true };
      bulkResult = res;
      const n = res.approved.length;
      toast.push({
        tone: "ok",
        title: `${plural(n, "edit")} approved${res.refused.length ? `, ${res.refused.length} blocked` : ""}`,
      });
      refreshAfterOwn();
      setTimeout(() => (flash = false), 700);
    } catch (err) {
      bulkError = err;
      if (err instanceof ApiError && (err.isNetwork || err.status >= 500)) checkDecision();
    } finally {
      bulkBusy = false;
    }
  }

  /* ---------------- run-level dialogs ---------------- */

  let fileOpen = $state(false);
  let fileEdit = $state("");
  let publishOpen = $state(false);
  let rejectOpen = $state(false);

  const editCells = $derived<PixelCell[]>(
    hunks.map((h, i) => {
      const s = statuses[i]!;
      return {
        id: h.id,
        tone: delivery && (s === "edited" || s === "pending") ? "idle" : s === "edited" ? "review" : s === "pending" ? (canReview ? "signal" : "idle") : s === "rejected" ? "bad" : "ok",
        label: `Edit ${i + 1}: ${delivery && (s === "edited" || s === "pending") ? "left out" : s}`,
      };
    }),
  );

  function onKey(e: KeyboardEvent) {
    // Shift+A approves every eligible edit (Graphite's "approve all"). Off while typing or with a dialog open.
    if (runActionsBlocked || !canReview || e.key !== "A" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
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
            label="{decided} of {hunks.length} edits decided: {shipping} approved, {statuses.filter((s) => s === 'rejected').length} rejected, {pending} {delivery ? "left out" : "pending"}"
          />
        {/if}
        <p>
          {#if canReview && firstOpen !== undefined}
            <button type="button" class="jump resume" data-testid="return-to-edit" onclick={() => focusCard(firstOpen! - 1)}>Finish edit {firstOpen} first</button>
          {:else if canReview && detail.error}
            <button type="button" class="jump resume" onclick={detail.load}>Check latest decisions</button>
          {:else if canReview && decisionPending}
            Checking saved decisions…
          {:else if canReview}
            {#if hunks.length === 1}
              <strong>{decided ? "Review complete" : "1 edit to review"}</strong>
            {:else}
              <strong class="num">{decided} of {hunks.length} edits</strong> decided
            {/if}{#if pending === 0 && shipping > 0}<span class="muted">, {retiredApproved || stale || needsSignoff ? "publication blocked" : `${shipping} approved`}</span>{/if}
          {:else if d.run.state === "publishing"}
            <strong>Publishing</strong> <span class="muted">the approved edits</span>
          {:else if d.run.state === "published"}
            <strong>{latestPub ? publicationLabel(latestPub) : "Delivery recorded"}</strong>
            <span class="muted">{latestPub?.rolledBackAt ? relTime(latestPub.rolledBackAt) : latestPub?.publishedAt ? relTime(latestPub.publishedAt) : ""}</span>
          {:else if d.run.state === "rejected"}
            <strong class="bad-text">Rejected</strong>
            <span class="muted">{d.run.reviewedAt ? relTime(d.run.reviewedAt) : ""}{d.run.reviewNote ? `: “${d.run.reviewNote}”` : ""}</span>
          {:else}
            <span class="muted">{humanize(d.run.state)}. Review opens when the run reaches awaiting approval.</span>
          {/if}
        </p>
      </div>
      <div class="buttons">
        {#if canReview && !stale && pending > 0}
          <Button
            variant="primary"
            busy={bulkBusy}
            disabled={runActionsBlocked || bulkCount === 0}
            data-testid="bulk-approve"
            title={bulkCount === 0
              ? "Review each remaining edit individually."
              : "Approve only pending edits with clear checks (Shift+A)"}
            aria-keyshortcuts="Shift+A"
            onclick={doBulk}
          >
            {bulkCount === 0 ? "No clear edits" : `Approve ${plural(bulkCount, "clear edit")}`}
          </Button>
        {/if}
        {#if latestPub?.status === "rolled_back"}
          <Button data-testid="new-revision" onclick={() => router.setQuery({ draft: d!.run.pageId })}>Review a new revision</Button>
        {:else if canReview && !stale}
          <Button
              variant={canReview && pending === 0 && shipping > 0 ? "primary" : "secondary"}
              data-testid="publish-open"
              disabled={runActionsBlocked || retiredApproved || needsSignoff || !shipping || !!d.approval.error}
              title={retiredApproved ? "An approved edit cites a retired fact" : needsSignoff ? "An approved edit needs a new sign-off" : canReview && !shipping ? "Approve an edit to preview it" : "Preview approved changes and choose a destination"}
              onclick={() => (publishOpen = true)}
            >
              Preview &amp; publish
            </Button>
        {/if}
        {#if canReview}
          <Button variant="danger" disabled={runActionsBlocked} data-testid="reject-run-open" aria-haspopup="dialog" onclick={() => (rejectOpen = true)}>{stale ? "Close outdated draft" : "Reject draft"}</Button>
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
  <article class="review" data-testid="review-workspace" data-run-id={d.run.id} data-state={d.run.state} aria-labelledby="run-title">
    {#if backHref}<a class="back" href={backHref}><span aria-hidden="true">‹</span> Back to queue</a>{/if}

    <header class="identity">
      <p class="path">
        <span class="page-path">{d.page.path}</span>
        <ExternalLink href={d.page.url}>Live page ↗</ExternalLink>
      </p>
      <h1 id="run-title" class="display" tabindex="-1" bind:this={titleEl}>{displayTitle(d.page.title)}</h1>
      {#if (d.run.state !== "no_changes" && d.run.state !== "failed") || why}
        <p class="why-line">
          <span class="k">Why this page</span>
          {#if why}{why}.{:else if d.draft.summary}{d.draft.summary}{:else}No priority signals were recorded for this run.{/if}
        </p>
      {/if}
      {#if canReview}
        <p class="muted small">Saved page {d.page.lastCrawledAt ? relTime(d.page.lastCrawledAt) : "date unknown"} · Public page not checked live</p>
      {/if}
    </header>
    {#if d.run.state === "failed"}
      <FailedRun detail={d} {readOnly} stale={!!detail.error || detail.loading} />
    {/if}
    {#if targetFailure}
      <div class="api-error" role="alert" data-testid="target-failure">
        <strong>The latest page scan failed{targetFailure.status ? ` (HTTP ${targetFailure.status})` : ""}.</strong>
        <p>Showing the last saved draft. Review and delivery are paused until a successful scan.</p>
        <a href={router.href("runs", null, { section: "manual", scan: d.page.path })}>Set up a rescan of this page</a>
      </div>
    {/if}
    {#if canReview && !stale && github?.effectiveMode === "remote"}
      {#key JSON.stringify([runId, github, d.page.contentHash])}
        <SourceCheck {runId} repo={github.repo || "Configured repository"} configured={github.tokenConfigured} />
      {/key}
    {/if}

    {#if detail.error}<ErrorNotice error={detail.error} retry={detail.load} />{/if}



    {#if canReview && needsSignoff && !stale && !retiredApproved}
      <div class="api-error" role="status" data-testid="signoff-expired">
        A previous approval needs a new decision before publishing.
        {#each hunks as edit, i (edit.id)}
          {#if edit.exception?.required && statusOf(edit) === "approved"}
            <button type="button" class="jump" onclick={() => focusCard(i)}>Review edit {i + 1}</button>
          {/if}
        {/each}
      </div>
    {/if}

    {#if bulkError}
      <div class="api-error" role="alert">
        <p>Couldn’t confirm bulk approval. {sentence(errorMessage(bulkError))} Check the latest decisions before trying again.</p>
      </div>
    {/if}
    {#if bulkResult}
      <div class="bulk-result" data-testid="bulk-result" role="status">
        <p>
          <strong>{plural(bulkResult.approved.length, "edit")} approved.</strong>
          {#if bulkResult.refused.length}{plural(bulkResult.refused.length, "blocked edit")} {bulkResult.refused.length === 1 ? "is" : "are"} left for you.{/if}
        </p>
        {#if bulkResult.refused.length}
          <ul>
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
      <GatePanel {gate} {blockedPending} {canReview} onjump={(n) => focusCard(n - 1)} />
    {:else if delivery && pending}
      <p class="muted" data-testid="omitted-summary">{shipping} included · {pending} left out. Unfinished edits are saved here for reference only.</p>
    {:else if d.run.state === "rejected" && hunks.some((h) => h.rejectionReason)}
      <p class="muted">
        Rejected as {rejectedAs}.
      </p>
    {/if}

    {#if d.publications.length}
      <PublicationList {readOnly} detail={d} onchanged={refreshAfterOwn} />
    {/if}

    {#if !readOnly && !targetFailure && !narrow && d.run.state !== "no_changes" && d.run.state !== "failed"}{@render bar()}{/if}
    {#if hunks.length > 1}
      <nav class="edit-nav" aria-label="Browse edits">
        <span>Edits</span>
        {#each hunks as h, i (h.id)}
          <button type="button" class="step" class:done={statuses[i] === "approved" || statuses[i] === "rejected"}
            aria-current={single && i === currentEdit ? "step" : undefined}
            aria-label={`Edit ${i+1}, ${h.sectionHeading}, ${delivery && (statuses[i] === "edited" || statuses[i] === "pending") ? "left out" : statuses[i]}`}
            title={h.sectionHeading}
            onclick={() => focusCard(i)}>{i+1}</button>
        {/each}
        <button type="button" class="mode" onclick={() => { focused = !single; currentEdit = 0; }}>
          {single ? "Show all edits" : "One at a time"}
        </button>
      </nav>
    {/if}
    <section class="edits" aria-labelledby="edits-h">
      <h2 id="edits-h" class="visually-hidden">Edits</h2>
      {#if d.run.state === "no_changes"}
        <section class="assessment" aria-label="Draft assessment">
          <h3 data-testid="run-state" data-state={d.run.state}>No edit proposed</h3>
          <RecordedAssessment inputs={d.draft.inputs} reason={d.run.noChangeReason} />
          {#if !readOnly && !targetFailure && d.newSearchComparison}
            <SearchComparison comparison={d.newSearchComparison} />
          {/if}
          {#if !readOnly && d.offerReview}
            {@const decision = d.offerReview.decision}
            <div class="offer-check" data-testid="offer-check">
              {#if decision === "unavailable"}
                <strong>Offer check unavailable</strong>
                <a href={router.href("brand", null, { section: "findings" })}>Check site findings</a>
              {:else}
                <strong>{decision === "valid" ? "Offer marked valid" : decision === "expired" ? "Offer marked expired" : "Offer needs review"}</strong>
                <p>We couldn’t match {d.offerReview.offers.join(" or ")} on the pricing page. This offer may have different terms.</p>
                <a href={router.href("brand", null, { section: "findings", offer: d.page.id })}>
                  {decision === "valid" || decision === "expired" ? "View offer decision" : "Review this offer"}
                </a>
              {/if}
            </div>
          {/if}
          {#if d.page.cooldown.inCooldown}
            <p class="muted">Automatic recheck paused for {plural(d.page.cooldown.daysRemaining, "day")}.{d.offerReview && d.offerReview.decision !== "unavailable" ? " You can review the offer now without using a model." : ""}</p>
          {/if}
          {#if !readOnly && d.page.activeRunId}
            <a href={router.href("inbox", d.page.activeRunId, { filter: "all" })}>Open the current refresh for this page</a>
          {:else if !readOnly && !targetFailure}
            <div><Button size="sm" onclick={() => router.setQuery({ draft: d!.page.id })}>Check again…</Button></div>
          {/if}
        </section>
      {:else if hunks.length === 0 && d.run.state !== "failed"}
        <p class="muted">No edits are available to review.</p>
      {/if}
      {#each hunks as h, i (h.id)}
        <div class="edit-slot" hidden={single && i !== currentEdit}>
        <HunkCard
          hunk={h}
          runId={d.run.id}
          pageUrl={d.page.url}
          position={i + 1}
          total={hunks.length}
          status={statuses[i]!}
          leftOut={delivery && (statuses[i] === "edited" || statuses[i] === "pending")}
          {canReview}
          {stale}
          scanFailed={!!targetFailure}
          {report}
          onexport={() => { fileEdit = h.id; fileOpen = true; }}
          {registerForm}
          onreload={checkDecision}
          onapprove={confirmation => approveHunk(h, confirmation)}
          onreviewed={(s) => reviewed(h, s)}
          ondecided={() => focusNext(i)}
        />
        </div>
      {/each}
    </section>

    {#if single && hunks.length > 1}
      <div class="pagination">
        <Button disabled={currentEdit === 0} onclick={() => focusCard(currentEdit - 1)}>← Previous</Button>
        <span class="muted" aria-live="polite">{currentEdit + 1} of {hunks.length}</span>
        <Button disabled={currentEdit === hunks.length - 1} onclick={() => focusCard(currentEdit + 1)}>Next edit →</Button>
      </div>
    {/if}
    {#if !readOnly && !targetFailure && narrow && d.run.state !== "no_changes" && d.run.state !== "failed"}{@render bar()}{/if}
    <div class="folds">
      <Disclosure title="Why this page">
        {#snippet summary()}{priorityLabel(d.priority.score)}, signals, queries and AI-answer prompts{/snippet}
        <WhyThisPage detail={d} />
      </Disclosure>
      <Disclosure title="Run details">
        {#snippet summary()}{usd(d.cost.totalUsd)} {d.cost.costIsEstimate ? "estimated" : "recorded"} for this refresh{#if d.eval}, judge score {d.eval.overallScore.toFixed(2)} of 5{/if}{#if d.run.draftModel}, drafted by {d.run.draftModel}{/if}{/snippet}
        <RunDetails detail={d} />
      </Disclosure>
    </div>

  </article>

  {#if fileOpen && d.hunks.some(h => h.id === fileEdit)}
    <ReviewFileModal bind:open={fileOpen} detail={d} editId={fileEdit} />
  {/if}
  {#if publishOpen && !targetFailure}
    <PublishModal bind:open={publishOpen} detail={d} onchanged={refreshAfterOwn} />
  {/if}
  {#if canReview}
    <RejectRunModal {stale} bind:open={rejectOpen} detail={d} onchanged={refreshAfterOwn} />
  {/if}
{/if}


<style>
  .pad {
    padding: var(--s-6);
  }
  .review {
    display: grid;
    gap: var(--s-4);
    max-width: 960px;
    margin-inline: auto;
    grid-template-columns: minmax(0,1fr);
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
  .assessment, .offer-check {
    display: grid;
    gap: var(--s-2);
    max-width: var(--measure);
    overflow-wrap: anywhere;
    line-height: var(--lh-read);
  }
  .assessment h3 { font-size: var(--t-read); }
  .offer-check {
    padding: var(--s-3) var(--s-4);
    margin-block: var(--s-2);
    border-left: 2px solid var(--review);
    background: var(--review-tint);
  }
  .offer-check a { display: inline-flex; align-items: center; min-height: 36px; color: var(--ink); width: fit-content; text-underline-offset: 3px; font-weight: 550; }
  .bad-text {
    color: var(--bad);
  }

  /* Keep actions visible only where the reading column has room for one row. */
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
    position: static;
    margin: 0;
    padding: var(--s-4);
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
  .resume { min-height: 32px; text-align: left; }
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
  .review .identity { gap: 8px; }
  .identity h1 { line-height: 1.12; text-wrap: pretty; }
  .why-line { color: var(--text-2); font-size: 13px; }
  .why-line .k { color: var(--ink); }
  .review .bar { margin: 0; }
  .review .bar:not(.bottom) { top: 8px; }
  .edit-slot { min-width: 0; }
  .edit-nav, .pagination { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .pagination { justify-content: space-between; }
  .edit-nav { color: var(--text-2); font-size: 13px; font-weight: 500; }
  .edit-nav span { margin-right: 4px; }
  .edit-nav button { background: var(--surface); border-radius: 6px; border: 1px solid var(--line-strong); min-height: 30px; min-width: 30px; }
  .edit-nav .step.done:not([aria-current]) { background: var(--wash-strong); color: var(--ink); }
  .edit-nav .mode { margin-left: auto; padding-inline: 8px; border-color: transparent; background: none; }
  .edit-nav button:hover { border-color: var(--ink); color: var(--ink); }
  .edit-nav button[aria-current] { background: var(--ink); color: white; border-color: var(--ink); }
  @media (max-width: 1160px) { .review .bar { position: static; } }
  @media (max-width: 899px) {
    .review .identity { gap: 4px; }
    .identity h1 { font-size: 28px; }
    .path :global(a) { display: inline-flex; align-items: center; min-height: 36px; }
    .path .page-path { flex: 1; min-width: 0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .edit-nav button { min-height: 40px; min-width: 36px; }
    .review .back { text-decoration: none; min-height: 40px; }
    .review { gap: 12px; padding-top: 6px; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .edit-slot:not([hidden]) { animation: show-edit 180ms var(--ease-out); }
    @keyframes show-edit { from { opacity: 0; transform: translateY(4px); } }
  }
</style>
