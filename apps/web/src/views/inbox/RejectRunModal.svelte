<script lang="ts">
  import { untrack } from "svelte";
  import { REJECTION_REASONS, type RejectionReason } from "@maintouch/shared";
  import { ApiError, closeStaleDraft, errorMessage, rejectRun, type RunDetail } from "$lib/api";
  import { plural } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { REJECTION_LABELS, sentence } from "./logic";
  import { guardReviewDialog } from "./review-dialog.svelte";

  /** Rejecting the whole run is terminal and teaches the agent, so it gets a dialog that says so (R16). */
  let { open = $bindable(), stale: initiallyStale, detail, onchanged }: { open: boolean; stale: boolean; detail: RunDetail; onchanged: () => void } = $props();

  const uid = $props.id();
  // Keep the exact snapshot and action the reviewer saw, even if another tab changes the page.
  // svelte-ignore state_referenced_locally
  const stale = initiallyStale;
  // svelte-ignore state_referenced_locally
  const expectedPageHash = detail.page.contentHash;
  const versions = untrack(() => Object.fromEntries(detail.hunks.map(h => [h.id, h.reviewVersion ?? 0])));
  const changed = $derived(!stale && detail.hunks.some(h => versions[h.id] !== (h.reviewVersion ?? 0)));
  let reason = $state<RejectionReason | "">("");
  let note = $state("");
  let busy = $state(false);
  const dismiss = guardReviewDialog(() => !!reason || !!note.trim(), () => busy, () => (open = false));
  let error = $state<unknown>(null);
  const pending = $derived(detail.hunks.filter((h) => h.reviewStatus === "pending").length);

  async function submit() {
    if (changed || (!reason && !stale) || busy) return;
    busy = true;
    error = null;
    try {
      if (stale) {
        await closeStaleDraft(detail.run.id, expectedPageHash);
        open = false;
        toast.push({ tone: "info", title: "Outdated draft closed", body: "The original edits remain in history." });
        onchanged();
        router.setQuery({ draft: detail.page.id });
        return;
      }
      if (!reason) return;
      const res = await rejectRun(detail.run.id, { versions, reason, note: note.trim() || undefined });
      open = false;
      toast.push({
        tone: "info",
        title: "Run rejected",
        body: `${plural(res.rejectedHunkIds.length, "pending edit")} rejected. It proposed a brand rule and a regression eval case.`,
        link: { href: router.href("brand", null, { rule: res.rule.id }), label: "Review the proposed rule" },
      });
      onchanged();
    } catch (err) {
      error = err;
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title={stale ? "Close outdated draft?" : "Reject this run"} width="560px" onrequestclose={dismiss}>
  <form
    id="{uid}-form"
    class="form"
    onsubmit={(e) => {
      e.preventDefault();
      submit();
    }}
  >
    {#if stale}
      <p>This will move the draft to Rejected and keep its original edits in history. It won’t publish anything, propose a rule or create an evaluation case.</p>
      <p>You can review the latest page next. The app will ask before starting a new refresh.</p>
    {:else}
    <p>
      This rejects the {plural(pending, "pending edit")} and closes the run without publishing. Your reason becomes a proposed brand rule and a
      regression eval case, so the agent learns from it.
    </p>
    <div class="field">
      <label for="{uid}-reason">Reason</label>
      <select id="{uid}-reason" bind:value={reason} disabled={busy} required data-testid="reject-run-reason">
        <option value="" disabled>Choose a reason</option>
        {#each REJECTION_REASONS as r (r)}<option value={r}>{REJECTION_LABELS[r]}</option>{/each}
      </select>
    </div>
    <div class="field">
      <label for="{uid}-note">Note <span class="hint">Optional. It seeds the proposed rule.</span></label>
      <textarea id="{uid}-note" rows="3" bind:value={note} readonly={busy} data-testid="reject-run-note"></textarea>
    </div>
    {/if}
    {#if changed}
      <p role="alert" class="bad-text">An edit changed. Close this window and check the latest review before rejecting the draft.</p>
    {:else if error}
      <div class="api-error" role="alert">
        <p>Couldn't reject the run: {sentence(errorMessage(error))}.</p>
        {#if error instanceof ApiError && error.code}<p class="meta"><span class="num">{error.status || "No response"}</span> <code>{error.code}</code></p>{/if}
      </div>
    {/if}
  </form>
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={dismiss}>Cancel</Button>
    <Button type="submit" form="{uid}-form" variant="danger" busy={busy} disabled={changed || (!stale && !reason)} data-testid="reject-run-submit">{stale ? "Close draft" : "Reject run"}</Button>
  {/snippet}
</Modal>

<style>
  .form {
    display: grid;
    gap: var(--s-3);
    max-width: var(--measure);
  }
  .field {
    display: grid;
    gap: var(--s-1);
  }
  label {
    font-weight: 500;
  }
  .hint {
    font-weight: 400;
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  select,
  textarea {
    width: 100%;
  }
  .api-error {
    padding: var(--s-2) var(--s-3);
    background: var(--bad-tint);
    border: 1px solid var(--bad-line);
    border-radius: var(--r-2);
    color: var(--bad);
  }
  .meta {
    font-size: var(--t-meta);
  }
</style>
