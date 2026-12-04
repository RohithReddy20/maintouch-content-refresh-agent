<script lang="ts">
  import { REJECTION_REASONS, type RejectionReason } from "@maintouch/shared";
  import {
    ApiError,
    bulkApprove,
    errorMessage,
    rejectRun,
    rollbackRun,
    type BulkApproveResult,
    type RollbackResult,
    type RunDetail,
  } from "$lib/api";
  import { humanize, plural, relTime, shortSha } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import { publicationRefs, REJECTION_LABELS, sectionLabel, sentence } from "./logic";
  import PublishModal from "./PublishModal.svelte";

  /**
   * Run-level decisions. Renders two sibling roots on purpose: the slim bar is `position: sticky` inside the review
   * column, and inline panels (results, confirms, forms) flow below it without sticking.
   */
  let { detail, onchanged }: { detail: RunDetail; onchanged: () => void } = $props();

  const uid = $props.id();
  const run = $derived(detail.run);
  const canReview = $derived(run.state === "awaiting_approval");
  const hunkById = $derived(new Map(detail.hunks.map((h) => [h.id, h])));
  const pendingCount = $derived(detail.approval.pending);
  const livePub = $derived(detail.publications.find((p) => p.status === "published") ?? null);
  const latestPub = $derived(detail.publications[0] ?? null);

  /* bulk approve */
  let override = $state(false);
  let bulkBusy = $state(false);
  let bulkError = $state<unknown>(null);
  let bulkResult = $state<BulkApproveResult | null>(null);
  const bulkCount = $derived(override ? pendingCount : detail.approval.bulkApprovableHunkIds.length);
  const blockedPending = $derived(pendingCount - detail.approval.bulkApprovableHunkIds.length);

  async function doBulk() {
    bulkBusy = true;
    bulkError = null;
    try {
      bulkResult = await bulkApprove(run.id, override ? { override: true } : {});
      onchanged();
    } catch (err) {
      bulkError = err;
    } finally {
      bulkBusy = false;
    }
  }

  const hunkLabel = (id: string) => {
    const h = hunkById.get(id);
    return h ? `#${h.hunkIndex} ${sectionLabel(h)}` : id;
  };

  /* publish */
  let publishOpen = $state(false);

  /* reject run */
  let rejectOpen = $state(false);
  let rejectReason = $state<RejectionReason | "">("");
  let rejectNote = $state("");
  let rejectBusy = $state(false);
  let rejectError = $state<unknown>(null);

  async function doReject() {
    if (!rejectReason) return;
    rejectBusy = true;
    rejectError = null;
    try {
      const res = await rejectRun(run.id, { reason: rejectReason, note: rejectNote.trim() || undefined });
      rejectOpen = false;
      toast.push({
        tone: "info",
        title: "Run rejected",
        body: `${plural(res.rejectedHunkIds.length, "pending hunk")} rejected. A proposed brand rule and a regression eval case were created.`,
        link: { href: router.href("brand", null, { rule: res.rule.id }), label: "Review the proposed rule" },
      });
      onchanged();
    } catch (err) {
      rejectError = err;
    } finally {
      rejectBusy = false;
    }
  }

  /* rollback */
  let rollbackOpen = $state(false);
  let rollbackBusy = $state(false);
  let rollbackError = $state<unknown>(null);
  let rollbackResult = $state<RollbackResult | null>(null);
  const liveRefs = $derived(livePub ? publicationRefs(livePub) : null);

  async function doRollback() {
    rollbackBusy = true;
    rollbackError = null;
    try {
      rollbackResult = await rollbackRun(run.id, livePub ? { publicationId: livePub.id } : {});
      rollbackOpen = false;
      onchanged();
    } catch (err) {
      rollbackError = err;
    } finally {
      rollbackBusy = false;
    }
  }

  const rollbackRefs = $derived(rollbackResult?.publication ? publicationRefs(rollbackResult.publication) : null);
</script>

{#snippet apiError(err: unknown)}
  <div class="api-error" role="alert">
    <p>{sentence(errorMessage(err))}</p>
    {#if err instanceof ApiError && err.code}<p class="xsmall muted"><span class="num">{err.status || "no response"}</span> <code>{err.code}</code></p>{/if}
  </div>
{/snippet}

<div class="bar" role="toolbar" aria-label="Run actions">
  <p class="state small" data-testid="run-state" data-state={run.state}>
    {#if canReview}
      <span class="seplist">
        <span class="ok-text"><span class="num">{detail.approval.eligible}</span> clean</span>
        <span class={detail.approval.blocked ? "bad-text" : "muted"}><span class="num">{detail.approval.blocked}</span> blocked</span>
        <span class="muted"><span class="num">{pendingCount}</span> pending</span>
      </span>
    {:else if run.state === "publishing"}
      <span class="warn-text">Publishing</span> <span class="muted">· the worker is shipping the approved hunks</span>
    {:else if run.state === "published"}
      <span class="ok-text">Published</span>
      {#if latestPub?.publishedAt}<span class="muted">{relTime(latestPub.publishedAt)}</span>{/if}
      {#if latestPub?.status === "rolled_back"}<span class="warn-text">· rolled back {relTime(latestPub.rolledBackAt)}</span>{/if}
    {:else if run.state === "rejected"}
      <span class="bad-text">Rejected</span> <span class="muted">{run.reviewedAt ? relTime(run.reviewedAt) : ""}</span>
      {#if run.reviewNote}<span class="muted">· “{run.reviewNote}”</span>{/if}
    {:else if run.state === "failed"}
      <span class="bad-text">Failed</span>{#if run.error}<span class="muted">: {run.error}</span>{/if}
    {:else}
      <span class="muted">{humanize(run.state)}. Review opens when the run reaches awaiting approval.</span>
    {/if}
  </p>

  <div class="buttons">
    {#if canReview}
      <label class="override small" title="Approve hunks the gate refuses too; each override is listed in the result">
        <input type="checkbox" bind:checked={override} data-testid="bulk-override" aria-describedby="{uid}-override-help" />
        Override the gate
      </label>
      <Button variant="primary" busy={bulkBusy} disabled={bulkCount === 0} data-testid="bulk-approve" onclick={doBulk}>
        {#if override}Approve all {plural(bulkCount, "pending hunk")}{:else if bulkCount === 0}Nothing clean to approve{:else}Bulk approve {plural(bulkCount, "clean hunk")}{/if}
      </Button>
    {/if}
    {#if canReview || run.state === "publishing" || run.state === "published"}
      <Button variant={canReview ? "secondary" : "ghost"} data-testid="publish-open" onclick={() => (publishOpen = true)}>
        {canReview ? "Preview & publish" : "Publication"}
      </Button>
    {/if}
    {#if livePub}
      <Button variant="danger" data-testid="rollback" aria-expanded={rollbackOpen} disabled={rollbackBusy} onclick={() => (rollbackOpen = !rollbackOpen)}>Roll back</Button>
    {/if}
    {#if canReview}
      <Button variant="danger" data-testid="reject-run-open" aria-expanded={rejectOpen} onclick={() => (rejectOpen = !rejectOpen)}>Reject run</Button>
    {/if}
  </div>
</div>

<div class="panels">
  {#if canReview && override}
    <p id="{uid}-override-help" class="small warn-note">
      Override is on: bulk approve will also approve {plural(Math.max(0, blockedPending), "pending hunk")} the gate refuses. Use it only when you've read the block reasons and disagree with them.
    </p>
  {:else if canReview}
    <p id="{uid}-override-help" class="visually-hidden">Approves hunks the gate refuses too.</p>
  {/if}

  {#if bulkError}{@render apiError(bulkError)}{/if}
  {#if bulkResult}
    <div class="result" data-testid="bulk-result" role="status">
      <p>
        <strong>Approved {plural(bulkResult.approved.length, "hunk")}.</strong>
        {#if bulkResult.refused.length}<span class="muted">Refused {bulkResult.refused.length}.</span>{/if}
      </p>
      {#if bulkResult.overridden.length}
        <p class="small warn-text">Approved by override despite the gate:</p>
        <ul>
          {#each bulkResult.overridden as o (o.hunkId)}
            <li class="small"><span class="hl">{hunkLabel(o.hunkId)}</span>: {o.reasons.map(sentence).join("; ")}</li>
          {/each}
        </ul>
      {/if}
      {#if bulkResult.refused.length}
        <p class="small bad-text">Refused by the gate:</p>
        <ul>
          {#each bulkResult.refused as r (r.hunkId)}
            <li class="small"><span class="hl">{hunkLabel(r.hunkId)}</span>: {r.reasons.map(sentence).join("; ")}</li>
          {/each}
        </ul>
      {/if}
      <button type="button" class="link small" onclick={() => (bulkResult = null)}>Dismiss</button>
    </div>
  {/if}

  {#if rejectOpen && canReview}
    <form
      class="inline-form"
      onsubmit={(e) => {
        e.preventDefault();
        doReject();
      }}
    >
      <p class="small">Rejects every pending hunk and the run. The reason seeds one proposed brand rule and a regression eval case.</p>
      <div class="grid2">
        <div class="field">
          <label for="{uid}-rr">Reason</label>
          <select id="{uid}-rr" bind:value={rejectReason} required data-testid="reject-run-reason">
            <option value="" disabled>Choose a reason</option>
            {#each REJECTION_REASONS as r (r)}<option value={r}>{REJECTION_LABELS[r]}</option>{/each}
          </select>
        </div>
        <div class="field">
          <label for="{uid}-rn">Note <span class="faint">(optional)</span></label>
          <textarea id="{uid}-rn" rows="2" bind:value={rejectNote} data-testid="reject-run-note"></textarea>
        </div>
      </div>
      <div class="row">
        <Button type="submit" variant="danger" busy={rejectBusy} disabled={!rejectReason} data-testid="reject-run-submit">Reject run</Button>
        <Button variant="ghost" disabled={rejectBusy} onclick={() => (rejectOpen = false)}>Cancel</Button>
      </div>
      {#if rejectError}{@render apiError(rejectError)}{/if}
    </form>
  {/if}

  {#if rollbackOpen && livePub}
    <div class="inline-form" role="group" aria-labelledby="{uid}-rb">
      <p id="{uid}-rb" class="small">
        {#if livePub.adapterType === "github_pr" && liveRefs?.mergeSha}
          Roll back this publication? This reverts merge <span class="num">{shortSha(liveRefs.mergeSha)}</span> in the git mirror and restores the pre-publish page version.
        {:else if livePub.adapterType === "github_pr"}
          Roll back this publication? This reverts its pull request and restores the pre-publish page version.
        {:else}
          Roll back this publication? This sends a signed rollback delivery to the webhook and restores the pre-publish page version.
        {/if}
      </p>
      <div class="row">
        <Button variant="danger" busy={rollbackBusy} data-testid="rollback-confirm" onclick={doRollback}>Confirm rollback</Button>
        <Button variant="ghost" disabled={rollbackBusy} onclick={() => (rollbackOpen = false)}>Cancel</Button>
      </div>
    </div>
  {/if}
  {#if rollbackError}{@render apiError(rollbackError)}{/if}
  {#if rollbackResult}
    <div class="result" data-testid="rollback-result" role="status">
      <p>
        <strong>{rollbackResult.duplicate ? "Already rolled back." : "Rolled back."}</strong>
        {#if rollbackResult.adapterType === "github_pr" && rollbackRefs?.revertSha}
          Revert commit <span class="num">{shortSha(rollbackRefs.revertSha)}</span>
        {:else if rollbackResult.rollbackRef}
          {rollbackResult.adapterType === "webhook" ? "Delivery" : "Reference"} <span class="num">{rollbackResult.rollbackRef}</span>
        {/if}
        {#if rollbackResult.rollbackVersion !== null}<span class="muted">· page version <span class="num">{rollbackResult.rollbackVersion}</span> restored</span>{/if}
      </p>
    </div>
  {/if}
</div>

{#if publishOpen}
  <PublishModal bind:open={publishOpen} {detail} {onchanged} />
{/if}

<style>
  .bar {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-3);
    flex-wrap: wrap;
    padding: var(--s-3) 0;
    background: var(--canvas);
    border-bottom: 1px solid var(--hair);
  }
  .state {
    min-width: 0;
  }
  .seplist {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--s-2);
  }
  .seplist > * + *::before {
    content: "·";
    margin-right: var(--s-2);
    color: var(--faint);
  }
  .buttons {
    display: flex;
    gap: var(--s-2);
    align-items: center;
    flex-wrap: wrap;
  }
  .override {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--graphite);
    cursor: pointer;
    margin-right: var(--s-1);
  }
  .override input {
    margin: 0;
    accent-color: var(--warn);
  }
  .panels {
    display: grid;
    gap: var(--s-2);
  }
  .panels:empty {
    display: none;
  }
  .result {
    padding: var(--s-3);
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    display: grid;
    gap: var(--s-1);
  }
  .result ul {
    margin: 0;
    padding-left: var(--s-5);
  }
  .hl {
    font-weight: 500;
  }
  .inline-form {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3);
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
  }
  .grid2 {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
    gap: var(--s-3);
  }
  .field {
    display: grid;
    gap: var(--s-1);
    align-content: start;
  }
  .field label {
    font-size: var(--t-sm);
    font-weight: 500;
  }
  .field select,
  .field textarea {
    width: 100%;
  }
  .row {
    display: flex;
    gap: var(--s-2);
  }
  .api-error {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
    font-size: var(--t-sm);
  }
  .warn-note {
    color: var(--warn);
  }
  .link {
    justify-self: start;
    border: 0;
    background: none;
    padding: 0;
    color: var(--act);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: var(--act-line);
  }
  .ok-text {
    color: var(--ok);
    font-weight: 500;
  }
  .warn-text {
    color: var(--warn);
  }
  .bad-text {
    color: var(--bad);
  }
</style>
