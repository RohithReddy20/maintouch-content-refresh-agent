<script lang="ts">
  import { REJECTION_REASONS, type InvariantReport, type RejectionReason } from "@maintouch/shared";
  import { ApiError, errorMessage, reviewHunk, type EditWarning, type HunkView } from "$lib/api";
  import { pathOf, plural } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import ClaimList from "./ClaimList.svelte";
  import InvariantList from "./InvariantList.svelte";
  import { CHANGE_TYPE_LABELS, INVARIANT_LABELS, invariantChecklist, REJECTION_LABELS, sectionLabel, sentence, splitSignals, warningLabel } from "./logic";
  import ProofDiff from "./ProofDiff.svelte";
  import UnifiedDiff from "./UnifiedDiff.svelte";

  let {
    hunk,
    runId,
    canReview,
    report,
    onchanged,
  }: {
    hunk: HunkView;
    runId: string;
    /** The run is awaiting approval (the API refuses reviews in any other state). */
    canReview: boolean;
    /** Drafting-time invariant report (final), for check details. */
    report: InvariantReport | null;
    onchanged: () => void;
  } = $props();

  const uid = $props.id();
  type Busy = "approve" | "edit" | "reject" | null;
  let mode = $state<"idle" | "edit" | "reject">("idle");
  let busy = $state<Busy>(null);
  let error = $state<unknown>(null);
  let editText = $state("");
  let editWarnings = $state<EditWarning[]>([]);
  let rejectReason = $state<RejectionReason | "">("");
  let rejectNote = $state("");

  const gate = $derived(hunk.approvalEligibility);
  const eligible = $derived(gate.eligible);
  const rejected = $derived(hunk.reviewStatus === "rejected");
  const checklist = $derived(invariantChecklist(hunk, report));
  const claimCounts = $derived(hunk.claimSummary);
  const unified = $derived(hunk.section.diff ?? hunk.textDiff);
  const signals = $derived(splitSignals(hunk.evidenceSignals));
  const verdictTone = $derived(
    hunk.judgeVerdict?.verdict === "accept" ? "ok" : hunk.judgeVerdict?.verdict === "revise" ? "warn" : "bad",
  );
  const failedChecks = $derived.by(() => {
    if (!(error instanceof ApiError) || error.status !== 422) return [];
    const d = error.details as { failedChecks?: unknown } | undefined;
    return Array.isArray(d?.failedChecks) ? d.failedChecks.filter((x): x is keyof typeof INVARIANT_LABELS => typeof x === "string" && x in INVARIANT_LABELS) : [];
  });

  async function act(kind: Exclude<Busy, null>, run: () => Promise<void>) {
    busy = kind;
    error = null;
    try {
      await run();
      onchanged();
    } catch (err) {
      error = err;
    } finally {
      busy = null;
    }
  }

  const approve = () =>
    act("approve", async () => {
      await reviewHunk(runId, hunk.id, { action: "approve" });
      editWarnings = [];
      mode = "idle";
    });

  function startEdit() {
    error = null;
    editText = hunk.effectiveText;
    mode = "edit";
  }

  const saveEdit = () =>
    act("edit", async () => {
      const res = await reviewHunk(runId, hunk.id, { action: "edit", editedText: editText });
      editWarnings = res.warnings ?? [];
      mode = "idle";
    });

  function startReject() {
    error = null;
    rejectReason = hunk.judgeVerdict?.reasonCode ?? "";
    rejectNote = "";
    mode = "reject";
  }

  const submitReject = () =>
    act("reject", async () => {
      if (!rejectReason) return;
      const res = await reviewHunk(runId, hunk.id, { action: "reject", reason: rejectReason, note: rejectNote.trim() || undefined });
      mode = "idle";
      const ruleId = res.rule?.id;
      toast.push({
        tone: "info",
        title: "Hunk rejected",
        body: "A proposed brand rule and a regression eval case were created from this rejection.",
        link: { href: router.href("brand", null, ruleId ? { rule: ruleId } : {}), label: "Review the proposed rule" },
      });
    });
</script>

<article
  class="hunk"
  class:clean={eligible && !rejected}
  class:blocked={!eligible && !rejected}
  class:is-rejected={rejected}
  data-testid="hunk-card"
  data-hunk-id={hunk.id}
  data-status={hunk.reviewStatus}
  data-eligible={String(eligible)}
  aria-labelledby="{uid}-h"
>
  <header>
    <div class="head">
      <p class="where">
        <span class="num ord" title="Hunk index (the judge and gate messages use the same numbering)">#{hunk.hunkIndex}</span>
        <span class="mono anchor">#{hunk.anchor}</span>
      </p>
      <h3 id="{uid}-h">{sectionLabel(hunk)}</h3>
      <div class="badges">
        <Badge>{CHANGE_TYPE_LABELS[hunk.changeType]}</Badge>
        <Badge tone={hunk.riskLevel === "high" ? "warn" : "neutral"}>{sentence(hunk.riskLevel)} risk</Badge>
        {#if hunk.reviewStatus === "approved"}<Badge tone="ok">Approved</Badge>{/if}
        {#if hunk.reviewStatus === "edited"}<Badge tone="ok">Edited and approved</Badge>{/if}
        {#if rejected}<Badge tone="bad">Rejected</Badge>{/if}
      </div>
    </div>
    {#if canReview}
      <div class="actions">
        <!-- Approving an edited hunk would discard the edit (the API clears editedText), so it is not offered. -->
        {#if hunk.reviewStatus !== "approved" && hunk.reviewStatus !== "edited"}
          <Button
            variant={eligible ? "primary" : "secondary"}
            size="sm"
            busy={busy === "approve"}
            disabled={busy !== null}
            data-testid="hunk-approve"
            title={eligible ? "Approve this change" : rejected ? "Undo the rejection and approve this change" : "The gate blocks this hunk; approving records your override"}
            onclick={approve}
          >
            {eligible ? "Approve" : rejected ? "Approve instead" : "Approve anyway"}
          </Button>
        {/if}
        <Button size="sm" disabled={busy !== null} data-testid="hunk-edit" aria-expanded={mode === "edit"} onclick={() => (mode === "edit" ? (mode = "idle") : startEdit())}>
          Edit
        </Button>
        {#if !rejected}
          <Button variant="danger" size="sm" disabled={busy !== null} data-testid="hunk-reject" aria-expanded={mode === "reject"} onclick={() => (mode === "reject" ? (mode = "idle") : startReject())}>
            Reject
          </Button>
        {/if}
      </div>
    {/if}
  </header>

  {#if rejected}
    <p class="line muted" data-testid="hunk-eligibility">
      Rejected{#if hunk.rejectionReason}: {REJECTION_LABELS[hunk.rejectionReason]}{/if}{#if hunk.rejectionNote}. “{hunk.rejectionNote}”{/if}
    </p>
  {:else}
    <div class="line" class:ok={eligible} class:bad={!eligible} data-testid="hunk-eligibility">
      {#if eligible}
        <p><span aria-hidden="true">✓</span> Clean to approve</p>
      {:else}
        <p class="blocked-title">Blocked by the approval gate</p>
        <ul class="reasons">
          {#each gate.reasons as r, i (i)}<li>{sentence(r)}</li>{/each}
        </ul>
      {/if}
      {#if gate.warnings.length}
        <p class="warnings">{gate.warnings.map(warningLabel).join(" · ")}</p>
      {/if}
    </div>
  {/if}

  {#if mode === "edit"}
    <form
      class="inline-form"
      onsubmit={(e) => {
        e.preventDefault();
        saveEdit();
      }}
    >
      <label for="{uid}-edit">Edited text <span class="faint">(Markdown, replaces the proposal; the gate re-checks it on save)</span></label>
      <textarea id="{uid}-edit" rows="7" bind:value={editText} data-testid="hunk-edit-text"></textarea>
      <div class="row">
        <Button type="submit" variant="primary" size="sm" busy={busy === "edit"} disabled={!editText.trim()} data-testid="hunk-edit-save">Save edit</Button>
        <Button variant="ghost" size="sm" disabled={busy !== null} onclick={() => (mode = "idle")}>Cancel</Button>
      </div>
    </form>
  {:else if mode === "reject"}
    <form
      class="inline-form"
      onsubmit={(e) => {
        e.preventDefault();
        submitReject();
      }}
    >
      <div class="grid2">
        <div class="field">
          <label for="{uid}-reason">Reason</label>
          <select id="{uid}-reason" bind:value={rejectReason} required data-testid="reject-reason">
            <option value="" disabled>Choose a reason</option>
            {#each REJECTION_REASONS as r (r)}<option value={r}>{REJECTION_LABELS[r]}</option>{/each}
          </select>
        </div>
        <div class="field">
          <label for="{uid}-note">Note <span class="faint">(optional, seeds the proposed rule)</span></label>
          <textarea id="{uid}-note" rows="2" bind:value={rejectNote} data-testid="reject-note"></textarea>
        </div>
      </div>
      <div class="row">
        <Button type="submit" variant="danger" size="sm" busy={busy === "reject"} disabled={!rejectReason} data-testid="reject-submit">Reject hunk</Button>
        <Button variant="ghost" size="sm" disabled={busy !== null} onclick={() => (mode = "idle")}>Cancel</Button>
      </div>
    </form>
  {/if}

  {#if error}
    <div class="action-error" role="alert">
      <p>{sentence(errorMessage(error))}</p>
      {#if failedChecks.length}
        <p class="small">Failing: {failedChecks.map((c) => INVARIANT_LABELS[c]).join(", ")}</p>
      {/if}
    </div>
  {/if}
  {#if editWarnings.length}
    <div class="edit-warnings" role="status">
      <p class="small">Saved. Your edit adds {plural(editWarnings.length, "number")} nothing grounds:</p>
      <ul>
        {#each editWarnings as w, i (i)}<li class="small">“{w.sentence}”: {w.detail}</li>{/each}
      </ul>
    </div>
  {/if}

  <div class="body">
    <ProofDiff before={hunk.originalText} after={hunk.effectiveText} label={hunk.reviewStatus === "edited" ? "Reviewer's edit" : "Proposed change"} />

    {#if hunk.section.applyError}
      <p class="small warn-note">
        This hunk no longer applies to the stored page ({hunk.section.applyError.reason.replace(/_/g, " ")}): {hunk.section.applyError.detail}
      </p>
    {/if}

    <p class="why small"><span class="k">Why</span> {hunk.rationale}</p>
    {#if signals.other.length || signals.facts}
      <p class="signals">
        <span class="k">Signals</span>
        {#each signals.other as s, i (i)}<span class="mono sig">{s}</span>{/each}
        {#if signals.facts}<span class="sig">{plural(signals.facts, "brand fact")} cited</span>{/if}
      </p>
    {/if}
    {#if hunk.linkAudit.length}
      <p class="small">
        <span class="k">Links added</span>
        {#each hunk.linkAudit as l, i (i)}
          {#if i > 0}{", "}{/if}<ExternalLink href={l.href}>{l.internal ? pathOf(l.href) : l.href}</ExternalLink>
          <span class={l.internal && l.crawled === false ? "bad-text" : "faint"}
            >({l.internal ? (l.crawled ? "live page" : "not in the crawl") : "external"})</span
          >
        {/each}
      </p>
    {/if}
    {#if hunk.cannibalization.length}
      <p class="small warn-note">
        Overlaps {plural(hunk.cannibalization.length, "other page")}:
        {#each hunk.cannibalization as c, i (i)}{#if i > 0}{"; "}{/if}<ExternalLink href={c.competingUrl}>{pathOf(c.competingUrl)}</ExternalLink> on “{c.matchedText}”{/each}
      </p>
    {/if}

    <details class="udiff-wrap">
      <summary>Unified diff</summary>
      <UnifiedDiff diff={unified} />
    </details>

    <section class="sub" aria-label="Claims">
      <h4>
        Claims
        <span class="counts small">
          {#if claimCounts.verified}<span class="ok-text">{claimCounts.verified} verified</span>{/if}
          {#if claimCounts.needs_review}<span class="warn-text">{claimCounts.needs_review} needs review</span>{/if}
          {#if claimCounts.ungrounded}<span class="bad-text">{claimCounts.ungrounded} ungrounded</span>{/if}
        </span>
      </h4>
      <ClaimList claims={hunk.claims} />
    </section>

    <div class="checks">
      <section class="sub" aria-label="Invariants">
        <h4>Invariants</h4>
        <InvariantList rows={checklist} />
      </section>
      <section class="sub judge" aria-label="Judge">
        <h4>Judge</h4>
        {#if hunk.judgeVerdict}
          <p>
            <Badge tone={verdictTone}>{sentence(hunk.judgeVerdict.verdict)}</Badge>
            {#if hunk.judgeVerdict.reasonCode}<span class="small muted">{REJECTION_LABELS[hunk.judgeVerdict.reasonCode]}</span>{/if}
          </p>
          <p class="small note">{hunk.judgeVerdict.note}</p>
        {:else}
          <p class="small bad-text">No judge verdict for this hunk, so it can't be clean-approved.</p>
        {/if}
      </section>
    </div>
  </div>
</article>

<style>
  .hunk {
    background: var(--card);
    border: 1px solid var(--hair);
    border-left: 3px solid var(--hair-strong);
    border-radius: var(--r-md);
    padding: var(--s-4) var(--s-5);
    display: grid;
    gap: var(--s-3);
    scroll-margin-top: 96px;
  }
  .hunk.clean {
    border-left-color: var(--ok);
  }
  .hunk.blocked {
    border-left-color: var(--bad);
  }
  .hunk.is-rejected {
    background: var(--canvas);
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: var(--s-4);
  }
  .head {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .where {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    font-size: var(--t-xs);
    color: var(--faint);
    min-width: 0;
  }
  .ord {
    color: var(--graphite);
  }
  .anchor {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  h3 {
    font-size: var(--t-lg);
    font-weight: 600;
  }
  .badges {
    display: flex;
    gap: var(--s-1);
    flex-wrap: wrap;
    margin-top: var(--s-1);
  }
  .actions {
    display: flex;
    gap: var(--s-2);
    flex: none;
  }
  .line {
    font-size: var(--t-sm);
  }
  .line.ok {
    color: var(--ok);
    font-weight: 500;
  }
  .line.bad .blocked-title {
    color: var(--bad);
    font-weight: 500;
  }
  .reasons {
    margin: 2px 0 0;
    padding-left: var(--s-5);
    color: var(--bad);
  }
  .reasons li {
    overflow-wrap: anywhere;
  }
  .warnings {
    margin-top: 2px;
    color: var(--warn);
    font-weight: 400;
  }
  .inline-form {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3);
    background: var(--canvas);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
  }
  .inline-form label {
    font-size: var(--t-sm);
    font-weight: 500;
  }
  .inline-form textarea,
  .inline-form select {
    width: 100%;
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
  .row {
    display: flex;
    gap: var(--s-2);
  }
  .action-error {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
    font-size: var(--t-sm);
  }
  .edit-warnings {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--warn);
    background: var(--warn-tint);
    border-radius: var(--r-sm);
  }
  .edit-warnings ul {
    margin: 2px 0 0;
    padding-left: var(--s-5);
  }
  .body {
    display: grid;
    gap: var(--s-3);
    padding-top: var(--s-3);
    border-top: 1px solid var(--hair);
  }
  .k {
    font-weight: 500;
    color: var(--ink);
    margin-right: var(--s-1);
  }
  .why {
    color: var(--graphite);
    max-width: 80ch;
  }
  .signals {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--s-1) var(--s-2);
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .signals .k {
    font-size: var(--t-sm);
  }
  .sig {
    padding: 0 6px;
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    background: var(--canvas);
    overflow-wrap: anywhere;
  }
  .warn-note {
    color: var(--warn);
  }
  .udiff-wrap summary {
    cursor: pointer;
    font-size: var(--t-sm);
    color: var(--act);
    width: fit-content;
    border-radius: var(--r-sm);
  }
  .udiff-wrap[open] summary {
    margin-bottom: var(--s-2);
  }
  .sub h4 {
    font-size: var(--t-sm);
    font-weight: 600;
    margin: 0 0 var(--s-2);
    display: flex;
    gap: var(--s-3);
    align-items: baseline;
  }
  .counts {
    display: inline-flex;
    gap: var(--s-2);
    font-weight: 400;
  }
  .checks {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
    gap: var(--s-5);
    padding-top: var(--s-3);
    border-top: 1px solid var(--hair);
  }
  .judge p:first-of-type {
    display: flex;
    gap: var(--s-2);
    align-items: center;
  }
  .note {
    margin-top: var(--s-1);
    color: var(--graphite);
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
