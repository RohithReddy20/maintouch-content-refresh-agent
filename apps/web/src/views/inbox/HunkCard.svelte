<script lang="ts">
  import { REJECTION_REASONS, type HunkReviewStatus, type InvariantReport, type RejectionReason } from "@maintouch/shared";
  import { tick } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { ApiError, errorMessage, reviewHunk, type EditWarning, type HunkView, type ReviewConfirmation } from "$lib/api";
  import { dateTime, pathOf, plural } from "$lib/format";
  import { pop } from "$lib/motion";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import ExceptionModal from "./ExceptionModal.svelte";
  import ClaimList from "./ClaimList.svelte";
  import { missingRestriction } from "./evidence-warnings";
  import InvariantList from "./InvariantList.svelte";
  import {
    CHANGE_TYPE_LABELS,
    CLAIM_STATUS_LABELS,
    CLAIM_TONE,
    INVARIANT_LABELS,
    invariantChecklist,
    liveInvariantFailures,
    REJECTION_LABELS,
    reasonText,
    sectionLabel,
    sentence,
    splitSignals,
    warningLabel,
  } from "./logic";
  import { locateClaims, numberClaims, sentenceSpans } from "./proof";
  import ProofDiff from "./ProofDiff.svelte";
  import UnifiedDiff from "./UnifiedDiff.svelte";

  let {
    hunk,
    runId,
    pageUrl,
    position,
    total,
    status,
    canReview,
    leftOut,
    stale,
    scanFailed,
    report,
    onexport,
    onapprove,
    registerForm,
    onreload,
    onreviewed,
    ondecided,
  }: {
    hunk: HunkView;
    runId: string;
    pageUrl: string;
    /** 1-based place in the run ("Edit 2 of 5"). */
    position: number;
    total: number;
    /** Review status as shown: the server's, or the optimistic one while an approve is in flight. */
    status: HunkReviewStatus;
    /** The run is awaiting approval (the API refuses reviews in any other state). */
    canReview: boolean;
    leftOut: boolean;
    stale: boolean;
    scanFailed: boolean;
    /** Drafting-time invariant report (final), for check details. */
    report: InvariantReport | null;
    /** Optimistic approve (the parent flips the status at once and reverts on error; this rejects with the error). */
    onapprove: (confirmation?: ReviewConfirmation) => Promise<void>;
    onexport: () => void;
    registerForm: (position: number) => () => void;
    onreload: () => void;
    /** A server-confirmed edit or reject: the parent records it and refetches. */
    onreviewed: (status: HunkReviewStatus) => void;
    /** Move focus to the next undecided edit. */
    ondecided: () => void;
  } = $props();

  const uid = $props.id();
  let mode = $state<"idle" | "edit" | "reject">("idle");
  let busy = $state<"edit" | "reject" | null>(null);
  let error = $state<{ what: string; err: unknown } | null>(null);
  let editText = $state("");
  let baseVersion = $state(0);
  type Revision = { reviewVersion: number; effectiveText: string; reviewStatus: string };
  let conflict = $state<Revision | null>(null);
  const latest = $derived<Revision>(conflict && conflict.reviewVersion > (hunk.reviewVersion ?? 0)
    ? conflict : { reviewVersion: hunk.reviewVersion ?? 0, reviewStatus: hunk.reviewStatus, effectiveText: hunk.effectiveText });
  const changed = $derived(mode !== "idle" && latest.reviewVersion !== baseVersion);
  const hasUpdated = $derived(changed && !busy);
  const matchesSaved = $derived(mode === "edit" && latest.effectiveText === editText);
  const unconfirmed = $derived(error?.err instanceof ApiError && (error.err.isNetwork || error.err.status >= 500));

  $effect(() => {
    if (mode !== "idle") return registerForm(position);
  });

  function beginDecision() {
    baseVersion = hunk.reviewVersion ?? 0;
    conflict = null;
    error = null;
  }

  function checkConflict(err: unknown) {
    if (!(err instanceof ApiError)) return false;
    if (err.isNetwork || err.status >= 500) onreload();
    if (err.status !== 409) return false;
    onreload();
    const data = err.details as Partial<Revision> | undefined;
    if (data && typeof data.reviewVersion === "number" && typeof data.effectiveText === "string" && typeof data.reviewStatus === "string") {
      conflict = { reviewVersion: data.reviewVersion, effectiveText: data.effectiveText, reviewStatus: data.reviewStatus };
      return true;
    }
    return false;
  }

  async function compare(useLatest: boolean) {
    if (useLatest) editText = latest.effectiveText;
    baseVersion = latest.reviewVersion;
    error = null;
    await tick();
    if (mode === "edit") editArea?.focus();
    else reasonSelect?.focus();
  }
  let editWarnings = $state<EditWarning[]>([]);
  let rejectReason = $state<RejectionReason | "">("");
  let initialReason = $state<RejectionReason | "">("");
  let rejectNote = $state("");
  const unsaved = $derived(mode === "edit" ? !matchesSaved
    : mode === "reject" && (rejectNote.length > 0 || rejectReason !== initialReason));
  $effect(() => {
    if (unsaved) return router.protect("review");
  });
  let exceptionOpen = $state(false);
  let detailsOpen = $state(false);
  let reading = $state<"Changes" | "Original" | "Revised">("Changes");
  let showSources = $state(false);
  let activeClaim = $state<string | null>(null);
  let card = $state<HTMLElement | null>(null);
  let focusVersion = 0;

  function highlightClaim(id: string | null) {
    const version = ++focusVersion;
    if (id !== null) {
      activeClaim = id;
      return;
    }
    // Removing a focused row or marker dispatches blur during a Svelte render.
    // Clear after teardown, unless another claim has already taken focus.
    queueMicrotask(() => {
      if (card?.isConnected && version === focusVersion) activeClaim = null;
    });
  }

  let editArea = $state<HTMLTextAreaElement | null>(null);
  let reasonSelect = $state<HTMLSelectElement | null>(null);

  const gate = $derived(hunk.approvalEligibility);
  const eligible = $derived(gate.eligible);
  const rejected = $derived(status === "rejected");
  const decided = $derived(status === "approved" || rejected);
  const human = $derived(hunk.editedText !== null || status === "edited");
  const invariantBlocked = $derived(stale || gate.retiredFact || liveInvariantFailures(gate.reasons).length > 0);
  const renewal = $derived(status === "approved" && hunk.exception?.required);
  const canApprove = $derived(canReview && mode === "idle" && (status !== "approved" || renewal) && !invariantBlocked && (status !== "edited" || hunk.editedText !== null));
  const canReject = $derived(canReview && mode !== "edit" && !rejected);

  const after = $derived(hunk.effectiveText);
  const spans = $derived(sentenceSpans(after));
  const numbered = $derived(numberClaims(hunk.claims, locateClaims(hunk.claims, after, spans)));
  const sentences = $derived(human || mode === "edit" ? [] : spans.map(s => after.slice(s.start, s.contentEnd)));
  const restrictions = $derived(numbered.flatMap(({ claim, sentence }) => {
    const text = sentence === null ? null : missingRestriction(claim, sentences[sentence], after);
    return text ? [{ id: claim.id, text }] : [];
  }));

  async function openClaim(id: string) {
    showSources = true;
    await tick();
    const row = document.getElementById("claim-" + id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }
  const markers = $derived.by(() => {
    const m = new Map<number, number[]>();
    for (const x of numbered) if (x.sentence !== null) m.set(x.sentence, [...(m.get(x.sentence) ?? []), x.n]);
    return m;
  });
  const activeSentence = $derived(numbered.find((x) => x.claim.id === activeClaim)?.sentence ?? null);
  const cells = $derived(
    numbered.map(({ claim, n }) => ({ tone: CLAIM_TONE[claim.status], id: claim.id, label: `Claim ${n}: ${CLAIM_STATUS_LABELS[claim.status].toLowerCase()}` })),
  );
  const cs = $derived(hunk.claimSummary);
  const claimTotal = $derived(cs.verified + cs.needs_review + cs.ungrounded);

  const look = $derived.by(() => {
    if (scanFailed && !rejected) return { word: "Review paused", tone: "review" };
    if (stale && !rejected) return { word: "Outdated", tone: "bad" };
    if (leftOut) return { word: "Left out", tone: "idle" };
    if (rejected) return { word: "Rejected", tone: "bad" };
    if (renewal) return { word: "Review again", tone: "review" };
    if (status === "edited") return { word: "Needs sign-off", tone: "review" };
    if (status === "approved") return { word: human ? "Signed off by reviewer" : "Approved", tone: "ok" };
    if (!canReview) return { word: "Not decided", tone: "idle" };
    if (invariantBlocked || cs.ungrounded) return { word: "Blocked", tone: "bad" };
    return eligible ? { word: "Ready", tone: "signal" } : { word: "Needs review", tone: "review" };
  });

  const checklist = $derived(invariantChecklist(hunk, report));
  const signals = $derived(splitSignals(hunk.evidenceSignals));
  const unified = $derived(hunk.section.diff ?? hunk.textDiff);
  const failedChecks = $derived.by(() => {
    const err = error?.err;
    if (!(err instanceof ApiError) || err.status !== 422) return [];
    const d = err.details as { failedChecks?: unknown } | undefined;
    return Array.isArray(d?.failedChecks) ? d.failedChecks.filter((x): x is keyof typeof INVARIANT_LABELS => typeof x === "string" && x in INVARIANT_LABELS) : [];
  });
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  const submitKey = mac ? "⌘ Enter" : "Ctrl Enter";

  function signalText(s: string): string {
    if (s.startsWith("gsc:")) return `Search: ${s.slice(4)}`;
    if (s.startsWith("aeo:")) return `AI answers: ${s.slice(4)}`;
    return s;
  }

  async function approve() {
    if (!canApprove) return;
    if (hunk.exception?.required) {
      exceptionOpen = true;
      return;
    }
    error = null;
    mode = "idle";
    const request = onapprove(); // flips the status synchronously
    try {
      await request;
      ondecided();
    } catch (err) {
      error = { what: "approve", err };
    }
  }

  async function openEdit() {
    if (stale || gate.retiredFact || mode !== "idle") return;
    beginDecision();
    editText = hunk.effectiveText;
    mode = "edit";
    await tick();
    editArea?.focus();
  }

  async function saveEdit() {
    if (!editText.trim() || busy || changed || stale || !canReview) return;
    busy = "edit";
    error = null;
    try {
      const res = await reviewHunk(runId, hunk.id, { action: "edit", editedText: editText, reviewVersion: baseVersion });
      editWarnings = res.warnings ?? [];
      mode = "idle";
      reading = "Changes";
      onreviewed("edited");
    } catch (err) {
      if (!checkConflict(err)) error = { what: "save the edit", err };
    } finally {
      busy = null;
    }
  }

  async function openReject() {
    if (mode !== "idle") return;
    beginDecision();
    rejectReason = hunk.judgeVerdict?.reasonCode ?? "";
    initialReason = rejectReason;
    rejectNote = "";
    mode = "reject";
    await tick();
    reasonSelect?.focus();
  }

  async function submitReject() {
    if (!rejectReason || busy || changed || !canReject) return;
    busy = "reject";
    error = null;
    try {
      const res = await reviewHunk(runId, hunk.id, { action: "reject", reviewVersion: baseVersion, reason: rejectReason, note: rejectNote.trim() || undefined });
      mode = "idle";
      onreviewed("rejected");
      const ruleId = res.rule?.id;
      // The one per-edit toast: it carries the link to the rule this rejection proposed (research-skills.md R3).
      toast.push({
        tone: "info",
        title: "1 edit rejected",
        body: "It proposed a brand rule and a regression eval case.",
        link: { href: router.href("brand", null, ruleId ? { rule: ruleId } : {}), label: "Review the proposed rule" },
      });
      ondecided();
    } catch (err) {
      if (!checkConflict(err)) error = { what: "reject the edit", err };
    } finally {
      busy = null;
    }
  }

  function close() {
    if (busy) return;
    if (unsaved && !window.confirm(mode === "edit" ? "Discard your unsaved wording?" : "Discard your unsaved rejection details?")) return;
    error = null;
    mode = "idle";
    card?.focus();
  }

  const isTyping = (el: HTMLElement) => el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";

  /** a / e / r while focus is inside this card; 1–7 and Cmd/Ctrl+Enter inside its reject form; Esc closes a form. */
  const keys: Attachment<HTMLElement> = (node) => {
    const onKey = (e: KeyboardEvent) => {
      if (!canReview || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      const t = e.target as HTMLElement;
      const inForm = !!t.closest("form");
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && inForm) {
        e.preventDefault();
        if (mode === "reject") submitReject();
        else if (mode === "edit") saveEdit();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape" && mode !== "idle") {
        e.preventDefault();
        close();
        return;
      }
      if (mode === "reject" && inForm && /^[1-7]$/.test(e.key) && t.tagName !== "TEXTAREA" && t.tagName !== "INPUT") {
        e.preventDefault();
        rejectReason = REJECTION_REASONS[Number(e.key) - 1] ?? rejectReason;
        return;
      }
      if (isTyping(t) || busy) return;
      const k = e.key.toLowerCase();
      if (k === "a" && !e.shiftKey && canApprove && !human) {
        e.preventDefault();
        approve();
      } else if (k === "e" && !e.shiftKey) {
        e.preventDefault();
        if (mode === "edit") close();
        else openEdit();
      } else if (k === "r" && !e.shiftKey && canReject) {
        e.preventDefault();
        openReject();
      }
    };
    node.addEventListener("keydown", onKey);
    return () => node.removeEventListener("keydown", onKey);
  };
</script>

<article
  bind:this={card}
  id="hunk-{hunk.id}"
  tabindex="-1"
  class="hunk {look.tone}"
  class:is-rejected={rejected}
  data-testid="hunk-card"
  data-hunk-id={hunk.id}
  data-status={status}
  data-eligible={String(eligible)}
  aria-labelledby="{uid}-h"
  {@attach keys}
>
  <header>
    <div class="heading">
      <h3 id="{uid}-h"><span class="ord">Edit {position} of {total}</span> <span class="sec">{sectionLabel(hunk)}</span></h3>
      <p class="meta">
        {CHANGE_TYPE_LABELS[hunk.changeType]}, <span class:risk-high={hunk.riskLevel === "high"}>{hunk.riskLevel} risk</span>
      </p>
    </div>
    <p class="status {look.tone}">
      {#key look.tone}<span class="px" aria-hidden="true" in:pop></span>{/key}
      {look.word}
    </p>
  </header>

  {#if rejected}
    <p class="verdict muted" data-testid="hunk-eligibility">
      {#if hunk.rejectionReason}Rejected as {REJECTION_LABELS[hunk.rejectionReason].toLowerCase()}.{:else}Rejected.{/if}
      {#if hunk.rejectionNote}“{hunk.rejectionNote}”{/if}
    </p>
  {:else if leftOut}
    <p class="verdict muted" data-testid="hunk-eligibility">{human ? "Saved without sign-off." : "Review was unfinished."} This wording was excluded from delivery.</p>
  {:else if scanFailed}
    <p class="verdict muted" data-testid="hunk-eligibility">
      {status === "approved" ? "Approval saved." : human ? "Edited wording saved." : "Awaiting review."}
      Delivery is paused until the page can be checked.
    </p>
  {:else if stale}
    <p class="verdict bad-text" data-testid="hunk-eligibility">The saved snapshot no longer supports this edit. Approval and delivery are blocked.</p>
  {:else if gate.retiredFact}
    <p class="verdict bad-text" data-testid="hunk-eligibility">Cannot publish. {gate.reasons[0]}</p>
  {:else if renewal}
    <p class="verdict review" data-testid="hunk-eligibility">The evidence or checks changed. Review this wording before delivery.</p>
  {:else if human && !invariantBlocked}
    <p class="verdict review" data-testid="hunk-eligibility">
      {status === "approved" ? "A reviewer signed off on this wording." : "Check the facts in your saved text before signing off."}
      The original claim checks and judge verdict only cover the earlier draft.
    </p>
  {:else if !eligible}
    <div class="verdict" class:review={look.tone === "review"} class:bad={look.tone !== "review"} data-testid="hunk-eligibility">
      <p>
        {invariantBlocked ? "Cannot publish. " : decided ? "Approved individually. " : ""}{gate.reasons.map(reasonText).join(". ")}.
      </p>
      {#if hunk.judgeVerdict && hunk.judgeVerdict.verdict !== "accept"}<p class="judge">Judge: {hunk.judgeVerdict.note}</p>{/if}
    </div>
  {:else if gate.warnings.length}
    <div class="verdict review" data-testid="hunk-eligibility">
      <p>Passes the gate. {gate.warnings.map(warningLabel).join(". ")}.</p>
      {#if hunk.judgeVerdict && hunk.judgeVerdict.verdict !== "accept"}<p class="judge">Judge: {hunk.judgeVerdict.note}</p>{/if}
    </div>
  {/if}

  {#if hunk.exception?.receipt && !leftOut}
    <details class="receipt" data-testid="review-receipt">
      <summary>{hunk.exception.receipt.current ? "Approved with reason" : "Prior sign-off"} · {dateTime(hunk.exception.receipt.at)}</summary>
      <p>{hunk.exception.receipt.reason}</p>
    </details>
  {/if}

  {#if hasUpdated}
    <section class="conflict" aria-label="A newer revision is available" data-testid="review-conflict">
      <strong role="alert">{matchesSaved ? "The saved version matches your text." : "A newer version of this edit was saved."}</strong>
      <p class="hint">Latest saved wording · {latest.reviewStatus}</p>
      <p class="latest">{latest.effectiveText}</p>
      {#if matchesSaved}
        <Button onclick={close}>Close editor</Button>
      {:else if mode === "edit"}
        <p>Your text is still below. Compare both versions before you save.</p>
        <div class="row">
          <Button onclick={() => compare(false)}>Continue with my text</Button>
          <Button variant="ghost" onclick={() => compare(true)}>Use saved wording</Button>
        </div>
      {:else if latest.reviewStatus !== "rejected"}
        <Button onclick={() => compare(false)}>Review my reason for this version</Button>
      {/if}
    </section>
  {/if}

  {#if mode === "edit"}
    <form
      class="inline-form"
      onsubmit={(e) => {
        e.preventDefault();
        saveEdit();
      }}
    >
      <label for="{uid}-edit">Your version of this section <span class="hint">Saving clears previous approval. Check your facts before signing off.</span></label>
      <textarea id="{uid}-edit" bind:this={editArea} readonly={!!busy} rows={Math.min(14, Math.max(4, editText.split("\n").length + 1))} bind:value={editText} data-testid="hunk-edit-text"></textarea>
      <div class="row">
        <Button type="submit" variant="primary" busy={busy === "edit"} disabled={changed || !canReview || stale || gate.retiredFact || !editText.trim()} data-testid="hunk-edit-save">Save edit</Button>
        <Button variant="ghost" disabled={busy !== null} onclick={close}>Cancel</Button>
        <span class="hint keys"><kbd>{submitKey}</kbd> saves, <kbd>Esc</kbd> cancels</span>
      </div>
    </form>
  {:else}
    <div class="manuscript">
      <div class="versions" role="group" aria-label="Compare wording">
        {#each ["Changes", "Original", "Revised"] as label}
          <button aria-pressed={reading === label} onclick={() => reading = label as typeof reading}>{label}</button>
        {/each}
      </div>
      {#if reading === "Changes"}
        <ProofDiff before={hunk.originalText} {after} {spans} {markers} active={activeSentence} tone={rejected ? "rejected" : decided ? "settled" : "proposed"} />
      {:else}
        <p class="plain-copy">{(reading === "Original" ? hunk.originalText : after) || "This section is empty."}</p>
      {/if}
    </div>
  {/if}

  {#if hunk.section.applyError}
    <p class="note bad">
      This edit no longer applies to the stored page ({hunk.section.applyError.reason.replace(/_/g, " ")}): {hunk.section.applyError.detail}
    </p>
  {/if}

  {#if error && !(unconfirmed && hasUpdated)}
    <div class="action-error" role="alert">
      {#if unconfirmed}
        <p>We couldn’t confirm that change. {mode === "edit" ? "Your text is still here. " : ""}Check the saved version when you reconnect.</p>
      {:else}
        <p>Couldn’t {error.what}. {sentence(errorMessage(error.err))}</p>
      {/if}
      {#if failedChecks.length}<p>Your text fails {failedChecks.map((c) => INVARIANT_LABELS[c].toLowerCase()).join(", ")}. Change it and save again.</p>{/if}
    </div>
  {/if}
  {#if editWarnings.length}
    <div class="note review" role="status">
      <p>Saved. Your edit adds {plural(editWarnings.length, "number")} nothing grounds:</p>
      <ul>
        {#each editWarnings as w, i (i)}<li>“{w.sentence}”: {w.detail}</li>{/each}
      </ul>
    </div>
  {/if}

  <section class="claims" aria-labelledby="{uid}-c {uid}-h">
    <div class="claims-head">
      <h4 id="{uid}-c">Evidence</h4>
      {#if claimTotal}
        <PixelStrip
          {cells}
          interactive
          active={activeClaim}
          onfocuscell={highlightClaim}
          onselect={openClaim}
          label="{cs.verified} verified, {cs.needs_review} need review, {cs.ungrounded} ungrounded"
        />
        <span class="claims-sum">
          <span class="num">{cs.verified} of {claimTotal}</span> verified{#if cs.needs_review}, <span class="num">{cs.needs_review}</span> {cs.needs_review === 1 ? "needs" : "need"} review{/if}{#if cs.ungrounded}, <span class="bad-text"><span class="num">{cs.ungrounded}</span> ungrounded</span>{/if}
        </span>
        {#if !cs.ungrounded && !cs.needs_review}
          <button class="sources" aria-expanded={showSources} onclick={() => showSources = !showSources}>{showSources ? "Hide sources ↑" : "Check sources ↓"}</button>
        {/if}
      {:else}
        <span class="claims-sum">{human ? "Claims in this wording have not been verified." : "No new claims detected in this edit."}</span>
      {/if}
    </div>
    {#each restrictions as restriction (restriction.id)}
      <div class="restriction" data-testid="restriction-warning">
        <p><strong>Check a limit in the source.</strong> The quote continues with “{restriction.text}”. Does the edit keep that restriction?</p>
        <button type="button" class="sources" onclick={() => openClaim(restriction.id)}>Show this quote</button>
      </div>
    {/each}
    {#if claimTotal && (showSources || cs.ungrounded || cs.needs_review)}
      <ClaimList items={numbered} active={activeClaim} onactive={highlightClaim} {sentences} />
    {/if}
  </section>

  {#if !human}<p class="why"><span class="k">Why this edit</span> {hunk.rationale}</p>{/if}

  <div class="actions">
    {#if canReview}
      {#if canApprove}
        <Button
          variant={eligible && !rejected ? "primary" : "secondary"}
          data-testid="hunk-approve"
          title={hunk.exception?.required ? "Review unresolved evidence and record your reason" : human ? "I checked this exact wording and approve it for publication" : eligible ? "Approve (A)" : rejected ? "Undo the rejection and approve (A)" : "The gate blocks this edit. Approving records your override (A)"}
          aria-keyshortcuts="a"
          onclick={approve}
        >
          {#if hunk.exception?.required}Review &amp; sign off{:else if human}Sign off on my text{:else}{eligible ? "Approve" : rejected ? "Approve instead" : "Approve anyway"}<kbd>A</kbd>{/if}
        </Button>
      {/if}
      <Button
        data-testid="hunk-edit"
        disabled={busy !== null || mode === "reject" || stale || gate.retiredFact}
        aria-expanded={mode === "edit"}
        title="Edit the text (E)"
        aria-keyshortcuts="e"
        onclick={() => (mode === "edit" ? close() : openEdit())}
      >
        Edit<kbd>E</kbd>
      </Button>
      {#if canReject}
        <Button
          variant="danger"
          data-testid="hunk-reject"
          disabled={busy !== null || mode === "edit"}
          aria-expanded={mode === "reject"}
          title="Reject with a reason (R)"
          aria-keyshortcuts="r"
          onclick={() => (mode === "reject" ? close() : openReject())}
        >
          Reject<kbd>R</kbd>
        </Button>
      {/if}
    {/if}
    <button type="button" class="more" aria-haspopup="dialog" data-testid="export-edit" disabled={mode !== "idle" || busy !== null}
      title="Preview this saved edit and its evidence as a text file" onclick={onexport}>Export edit</button>
    <button type="button" class="more" aria-expanded={detailsOpen} aria-controls="{uid}-details" onclick={() => (detailsOpen = !detailsOpen)}>
      {detailsOpen ? "Hide checks and sources" : "Checks and sources"}
    </button>
  </div>

  {#if mode === "reject"}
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
          <select id="{uid}-reason" bind:this={reasonSelect} bind:value={rejectReason} disabled={!!busy} required data-testid="reject-reason">
            <option value="" disabled>Choose a reason</option>
            {#each REJECTION_REASONS as r, i (r)}<option value={r}>{i + 1}. {REJECTION_LABELS[r]}</option>{/each}
          </select>
        </div>
        <div class="field">
          <label for="{uid}-note">Note <span class="hint">Optional. It seeds the proposed brand rule.</span></label>
          <textarea id="{uid}-note" rows="2" readonly={!!busy} bind:value={rejectNote} data-testid="reject-note"></textarea>
        </div>
      </div>
      <div class="row">
        <Button type="submit" variant="danger" busy={busy === "reject"} disabled={changed || !canReject || !rejectReason} data-testid="reject-submit">Reject edit</Button>
        <Button variant="ghost" disabled={busy !== null} onclick={close}>Cancel</Button>
        <span class="hint keys"><kbd>1</kbd>–<kbd>7</kbd> pick a reason, <kbd>{submitKey}</kbd> rejects</span>
      </div>
    </form>
  {/if}

  {#if detailsOpen}
    <div class="details" id="{uid}-details">
      <section>
        <h4>Judge</h4>
        {#if hunk.judgeVerdict}
          <p><strong class="judge-verdict">{sentence(hunk.judgeVerdict.verdict)}</strong>{#if hunk.judgeVerdict.reasonCode}, {REJECTION_LABELS[hunk.judgeVerdict.reasonCode].toLowerCase()}{/if}. {hunk.judgeVerdict.note}</p>
        {:else}
          <p class="bad-text">No judge verdict for this edit, so it can't pass the gate.</p>
        {/if}
      </section>
      <section>
        <h4>Invariants</h4>
        <InvariantList rows={checklist} />
      </section>
      {#if signals.other.length || signals.facts}
        <section>
          <h4>Evidence the agent used</h4>
          <ul class="plain">
            {#each signals.other as s, i (i)}<li>{signalText(s)}</li>{/each}
            {#if signals.facts}<li>{plural(signals.facts, "brand fact")} cited</li>{/if}
          </ul>
        </section>
      {/if}
      {#if hunk.linkAudit.length}
        <section>
          <h4>Links added</h4>
          <ul class="plain">
            {#each hunk.linkAudit as l, i (i)}
              <li>
                <ExternalLink href={l.href} base={pageUrl}>{l.internal ? pathOf(l.href) : l.href}</ExternalLink>
                <span class={l.internal && l.crawled === false ? "bad-text" : "muted"}>{l.internal ? (l.crawled ? "a live page" : "not in the crawl") : "external"}</span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {#if hunk.cannibalization.length}
        <section>
          <h4>Overlaps with other pages</h4>
          <ul class="plain">
            {#each hunk.cannibalization as c, i (i)}
              <li><ExternalLink href={c.competingUrl}>{pathOf(c.competingUrl)}</ExternalLink> on “{c.matchedText}”</li>
            {/each}
          </ul>
        </section>
      {/if}
      <section>
        <h4>Source view</h4>
        <UnifiedDiff diff={unified} />
      </section>
    </div>
  {/if}
</article>

{#if exceptionOpen}
  <ExceptionModal bind:open={exceptionOpen} {hunk} allowed={!!canApprove} submit={onapprove} {ondecided} />
{/if}

<style>
  .conflict {
    display: grid;
    gap: var(--s-2);
    border-left: 3px solid var(--review-ring);
    border-radius: var(--r-1);
    background: var(--review-tint);
    padding: var(--s-3);
    min-width: 0;
  }
  .latest { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 30dvh; overflow: auto; }
  .receipt { border-block: 1px solid var(--line); overflow-wrap: anywhere; }
  .receipt summary { cursor: pointer; font-weight: 550; padding-block: 12px; }
  .receipt p { white-space: pre-wrap; margin-bottom: var(--s-3); }
  .hunk {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) var(--s-5);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    box-shadow: var(--z-1);
    scroll-margin-top: 76px;
    min-width: 0;
  }
  .hunk.ok {
    border-color: var(--ok-line);
  }
  .hunk.bad:not(.is-rejected) {
    border-color: var(--bad-line);
  }
  .hunk.is-rejected {
    background: var(--canvas);
  }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--s-3);
  }
  .heading {
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  h3 {
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    font-weight: 600;
    text-wrap: pretty;
  }
  .ord {
    margin-right: var(--s-2);
  }
  .sec {
    font-weight: 500;
    color: var(--text-2);
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .risk-high {
    color: var(--review);
    font-weight: 500;
  }
  .status {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-meta);
    font-weight: 600;
    line-height: var(--lh-ui);
    white-space: nowrap;
  }
  .status .px {
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .status.signal .px {
    background: var(--signal);
  }
  .status.ok {
    color: var(--ok);
  }
  .status.ok .px {
    background: var(--ok-fill);
  }
  .status.bad {
    color: var(--bad);
  }
  .status.bad .px {
    background: var(--bad-fill);
  }
  .status.idle {
    color: var(--text-2);
  }
  .status.idle .px {
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .verdict {
    display: grid;
    gap: 2px;
    font-size: var(--t-ui);
    max-width: var(--measure);
  }
  .verdict.bad {
    color: var(--bad);
  }
  .verdict.review {
    color: var(--review);
  }
  .verdict.muted {
    color: var(--text-2);
  }
  .judge {
    color: var(--text-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .claims {
    display: grid;
    gap: var(--s-1);
  }
  .claims-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-3);
  }
  h4 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  .claims-sum {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .bad-text {
    color: var(--bad);
  }
  .why {
    font-size: var(--t-ui);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .k {
    font-weight: 600;
    color: var(--ink);
    margin-right: var(--s-1);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2);
  }
  .actions :global(kbd) {
    margin-left: 2px;
    min-width: 16px;
    background: transparent;
    border-color: currentColor;
    box-shadow: none;
    color: inherit;
    opacity: 0.6;
    line-height: 14px;
  }
  @media not ((hover: hover) and (pointer: fine)) {
    .actions :global(kbd),
    .keys {
      display: none;
    }
  }
  .more + .more { margin-left: 0; }
  .more {
    margin-left: auto;
    min-height: 32px;
    border: 0;
    background: none;
    padding: 0 var(--s-1);
    color: var(--text-2);
    font-size: var(--t-meta);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  @media (hover: hover) and (pointer: fine) {
    .more:hover {
      color: var(--ink);
      text-decoration-color: var(--ink);
    }
  }
  @media (pointer: coarse) {
    .more {
      min-height: 44px;
    }
  }
  .inline-form {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3);
    background: var(--canvas);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .inline-form label {
    font-size: var(--t-ui);
    font-weight: 500;
  }
  .inline-form textarea,
  .inline-form select {
    width: 100%;
  }
  .hint {
    font-weight: 400;
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .keys {
    margin-left: auto;
  }
  @media not ((hover: hover) and (pointer: fine)) {
    .keys {
      display: none;
    }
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
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2);
  }
  .action-error {
    display: grid;
    gap: 2px;
    padding: var(--s-2) var(--s-3);
    background: var(--bad-tint);
    border: 1px solid var(--bad-line);
    border-radius: var(--r-2);
    color: var(--bad);
  }
  .note {
    font-size: var(--t-ui);
  }
  .note.bad {
    color: var(--bad);
  }
  .note.review {
    padding: var(--s-2) var(--s-3);
    background: var(--review-tint);
    border: 1px solid var(--review-line);
    border-radius: var(--r-2);
    color: var(--review);
  }
  .note ul {
    margin: 2px 0 0;
    padding-left: var(--s-5);
  }
  .details {
    display: grid;
    gap: var(--s-4);
    padding-top: var(--s-3);
    border-top: 1px solid var(--line);
  }
  .details section {
    display: grid;
    gap: var(--s-1);
    min-width: 0;
  }
  .details p,
  .plain {
    font-size: var(--t-ui);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .judge-verdict {
    color: var(--ink);
  }
  .plain {
    margin: 0;
    padding-left: var(--s-4);
    display: grid;
    gap: 2px;
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--text-2);
  }
  @media (max-width: 899px) {
    .hunk {
      padding: var(--s-3) var(--s-4);
      scroll-margin-top: var(--s-4);
    }
  }
  @media (max-width: 599px) {
    header {
      flex-direction: column;
      gap: var(--s-1);
    }
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
    .more {
      margin-left: 0;
    }
  }
  .hunk { grid-template-columns: minmax(0, 1fr); gap: 14px; }
  .hunk .sec { color: var(--ink); font-weight: 600; font-size: var(--t-read); }
  .hunk .ord { color: var(--text-2); font-weight: 500; font-size: var(--t-meta); }
  .status { padding: 4px 8px; border-radius: 6px; background: var(--canvas); }
  .status.signal { background: var(--signal-tint); color: var(--signal-ink); }
  .status.review, .verdict.review { background: var(--review-tint); color: var(--review); }
  .status.review .px { background: var(--review-ring); }
  .status.bad, .verdict.bad { background: var(--bad-tint); }
  .verdict.bad, .verdict.review { padding: 12px; border-radius: 6px; }
  .manuscript { border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
  .versions { display: flex; padding: 0 10px; border-bottom: 1px solid var(--line); gap: 12px; }
  .versions button, .sources { background: none; color: var(--text-2); border: 0; min-height: 36px; font-size: 13px; font-weight: 500; }
  .versions button { padding: 0 4px; border-bottom: 2px solid transparent; }
  .versions button[aria-pressed="true"] { color: var(--ink); border-color: var(--ink); font-weight: 600; }
  .versions button:hover, .sources:hover { color: var(--ink); }
  .manuscript :global(.proof-wrap), .plain-copy { padding: 16px; overflow-wrap: anywhere; }
  .plain-copy { white-space: pre-wrap; font-size: var(--t-read); line-height: var(--lh-read); }
  .sources { margin-left: auto; text-decoration: underline; text-underline-offset: 3px; }
  .restriction {
    border-left: 2px solid var(--review); background: var(--review-tint);
    padding: var(--s-3) var(--s-3) var(--s-1); color: var(--ink); line-height: 1.5;
  }
  .restriction .sources { padding: 0; color: var(--ink); }
  .actions { border-top: 1px solid var(--line); padding-top: 14px; }
  .why { font-size: 13px; }
  @media (max-width: 599px) {
    .hunk { padding: 14px; }
    .versions { gap: 6px; padding-inline: 5px; justify-content: space-around; }
    .versions button, .sources { min-height: 44px; }
    .manuscript :global(.proof-wrap), .plain-copy { padding: 12px; }
    .claims-head { gap: 6px; }
    .sources { margin-left: 0; }
  }
</style>
