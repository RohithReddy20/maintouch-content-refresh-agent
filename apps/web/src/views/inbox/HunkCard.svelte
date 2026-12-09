<script lang="ts">
  import { REJECTION_REASONS, type HunkReviewStatus, type InvariantReport, type RejectionReason } from "@maintouch/shared";
  import { tick } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { ApiError, errorMessage, reviewHunk, type EditWarning, type HunkView } from "$lib/api";
  import { pathOf, plural } from "$lib/format";
  import { pop } from "$lib/motion";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import ClaimList from "./ClaimList.svelte";
  import InvariantList from "./InvariantList.svelte";
  import {
    CHANGE_TYPE_LABELS,
    CLAIM_STATUS_LABELS,
    CLAIM_TONE,
    INVARIANT_LABELS,
    invariantChecklist,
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
    position,
    total,
    status,
    canReview,
    report,
    onapprove,
    onreviewed,
    ondecided,
  }: {
    hunk: HunkView;
    runId: string;
    /** 1-based place in the run ("Edit 2 of 5"). */
    position: number;
    total: number;
    /** Review status as shown: the server's, or the optimistic one while an approve is in flight. */
    status: HunkReviewStatus;
    /** The run is awaiting approval (the API refuses reviews in any other state). */
    canReview: boolean;
    /** Drafting-time invariant report (final), for check details. */
    report: InvariantReport | null;
    /** Optimistic approve (the parent flips the status at once and reverts on error; this rejects with the error). */
    onapprove: () => Promise<void>;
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
  let editWarnings = $state<EditWarning[]>([]);
  let rejectReason = $state<RejectionReason | "">("");
  let rejectNote = $state("");
  let detailsOpen = $state(false);
  let activeClaim = $state<string | null>(null);
  let card = $state<HTMLElement | null>(null);
  let editArea = $state<HTMLTextAreaElement | null>(null);
  let reasonSelect = $state<HTMLSelectElement | null>(null);

  const gate = $derived(hunk.approvalEligibility);
  const eligible = $derived(gate.eligible);
  const rejected = $derived(status === "rejected");
  const decided = $derived(status !== "pending");
  // Approving an edited hunk would discard the edit (the API clears editedText), so it is not offered.
  const canApprove = $derived(canReview && status !== "approved" && status !== "edited");
  const canReject = $derived(canReview && !rejected);

  const after = $derived(hunk.effectiveText);
  const spans = $derived(sentenceSpans(after));
  const numbered = $derived(numberClaims(hunk.claims, locateClaims(hunk.claims, after, spans)));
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
    if (rejected) return { word: "Rejected", tone: "bad" };
    if (status === "edited") return { word: "Edited and approved", tone: "ok" };
    if (status === "approved") return { word: "Approved", tone: "ok" };
    if (!canReview) return { word: "Not decided", tone: "idle" };
    return eligible ? { word: "Awaiting you", tone: "signal" } : { word: "Blocked", tone: "bad" };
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
    error = null;
    mode = "idle";
    const request = onapprove(); // flips the status synchronously
    ondecided();
    try {
      await request;
    } catch (err) {
      error = { what: "approve", err };
    }
  }

  async function openEdit() {
    error = null;
    editText = hunk.effectiveText;
    mode = "edit";
    await tick();
    editArea?.focus();
  }

  async function saveEdit() {
    if (!editText.trim() || busy) return;
    busy = "edit";
    error = null;
    try {
      const res = await reviewHunk(runId, hunk.id, { action: "edit", editedText: editText });
      editWarnings = res.warnings ?? [];
      mode = "idle";
      onreviewed("edited");
      ondecided();
    } catch (err) {
      error = { what: "save the edit", err };
    } finally {
      busy = null;
    }
  }

  async function openReject() {
    error = null;
    rejectReason = hunk.judgeVerdict?.reasonCode ?? "";
    rejectNote = "";
    mode = "reject";
    await tick();
    reasonSelect?.focus();
  }

  async function submitReject() {
    if (!rejectReason || busy) return;
    busy = "reject";
    error = null;
    try {
      const res = await reviewHunk(runId, hunk.id, { action: "reject", reason: rejectReason, note: rejectNote.trim() || undefined });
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
      error = { what: "reject the edit", err };
    } finally {
      busy = null;
    }
  }

  function close() {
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
      if (k === "a" && !e.shiftKey && canApprove) {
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
  {:else if !eligible}
    <div class="verdict bad" data-testid="hunk-eligibility">
      <p>
        {decided ? "Approved over the gate, which blocks it: " : "Blocked: "}{gate.reasons.map((r) => reasonText(r).replace(/^The /, "the ")).join("; ")}.
      </p>
      {#if hunk.judgeVerdict && hunk.judgeVerdict.verdict !== "accept"}<p class="judge">Judge: {hunk.judgeVerdict.note}</p>{/if}
    </div>
  {:else if gate.warnings.length}
    <div class="verdict review" data-testid="hunk-eligibility">
      <p>Passes the gate. {gate.warnings.map(warningLabel).join(". ")}.</p>
      {#if hunk.judgeVerdict && hunk.judgeVerdict.verdict !== "accept"}<p class="judge">Judge: {hunk.judgeVerdict.note}</p>{/if}
    </div>
  {:else}
    <p class="verdict ok" data-testid="hunk-eligibility">Passes the gate: invariants hold, no ungrounded claims, the judge accepts it.</p>
  {/if}

  {#if mode === "edit"}
    <form
      class="inline-form"
      onsubmit={(e) => {
        e.preventDefault();
        saveEdit();
      }}
    >
      <label for="{uid}-edit">Your version of this section <span class="hint">Markdown. The gate re-checks it when you save.</span></label>
      <textarea id="{uid}-edit" bind:this={editArea} rows={Math.min(14, Math.max(4, editText.split("\n").length + 1))} bind:value={editText} data-testid="hunk-edit-text"></textarea>
      <div class="row">
        <Button type="submit" variant="primary" busy={busy === "edit"} disabled={!editText.trim()} data-testid="hunk-edit-save">Save edit</Button>
        <Button variant="ghost" disabled={busy !== null} onclick={close}>Cancel</Button>
        <span class="hint keys"><kbd>{submitKey}</kbd> saves, <kbd>Esc</kbd> cancels</span>
      </div>
    </form>
  {:else}
    <ProofDiff before={hunk.originalText} {after} {spans} {markers} active={activeSentence} tone={rejected ? "rejected" : decided ? "settled" : "proposed"} />
  {/if}

  {#if hunk.section.applyError}
    <p class="note bad">
      This edit no longer applies to the stored page ({hunk.section.applyError.reason.replace(/_/g, " ")}): {hunk.section.applyError.detail}
    </p>
  {/if}

  {#if error}
    <div class="action-error" role="alert">
      <p>Couldn't {error.what}: {sentence(errorMessage(error.err))}.{#if error.what === "approve"} The edit is still pending.{/if}</p>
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

  <section class="claims" aria-labelledby="{uid}-c">
    <div class="claims-head">
      <h4 id="{uid}-c">Claims</h4>
      {#if claimTotal}
        <PixelStrip
          {cells}
          interactive
          active={activeClaim}
          onfocuscell={(id) => (activeClaim = id)}
          label="{cs.verified} verified, {cs.needs_review} need review, {cs.ungrounded} ungrounded"
        />
        <span class="claims-sum">
          <span class="num">{cs.verified} of {claimTotal}</span> verified{#if cs.needs_review}, <span class="num">{cs.needs_review}</span> {cs.needs_review === 1 ? "needs" : "need"} review{/if}{#if cs.ungrounded}, <span class="bad-text"><span class="num">{cs.ungrounded}</span> ungrounded</span>{/if}
        </span>
      {:else}
        <span class="claims-sum">No factual claims in this edit.</span>
      {/if}
    </div>
    {#if claimTotal}
      <ClaimList items={numbered} active={activeClaim} onactive={(id) => (activeClaim = id)} />
    {/if}
  </section>

  <p class="why"><span class="k">Why this edit</span> {hunk.rationale}</p>

  <div class="actions">
    {#if canReview}
      {#if canApprove}
        <Button
          variant={eligible && !rejected ? "primary" : "secondary"}
          data-testid="hunk-approve"
          title={eligible ? "Approve (A)" : rejected ? "Undo the rejection and approve (A)" : "The gate blocks this edit. Approving records your override (A)"}
          aria-keyshortcuts="a"
          onclick={approve}
        >
          {eligible ? "Approve" : rejected ? "Approve instead" : "Approve anyway"}<kbd>A</kbd>
        </Button>
      {/if}
      <Button
        data-testid="hunk-edit"
        disabled={busy !== null}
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
          disabled={busy !== null}
          aria-expanded={mode === "reject"}
          title="Reject with a reason (R)"
          aria-keyshortcuts="r"
          onclick={() => (mode === "reject" ? close() : openReject())}
        >
          Reject<kbd>R</kbd>
        </Button>
      {/if}
    {/if}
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
          <select id="{uid}-reason" bind:this={reasonSelect} bind:value={rejectReason} required data-testid="reject-reason">
            <option value="" disabled>Choose a reason</option>
            {#each REJECTION_REASONS as r, i (r)}<option value={r}>{i + 1}. {REJECTION_LABELS[r]}</option>{/each}
          </select>
        </div>
        <div class="field">
          <label for="{uid}-note">Note <span class="hint">Optional. It seeds the proposed brand rule.</span></label>
          <textarea id="{uid}-note" rows="2" bind:value={rejectNote} data-testid="reject-note"></textarea>
        </div>
      </div>
      <div class="row">
        <Button type="submit" variant="danger" busy={busy === "reject"} disabled={!rejectReason} data-testid="reject-submit">Reject edit</Button>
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
                <ExternalLink href={l.href}>{l.internal ? pathOf(l.href) : l.href}</ExternalLink>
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

<style>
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
  .verdict.ok {
    color: var(--ok);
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
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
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
</style>
