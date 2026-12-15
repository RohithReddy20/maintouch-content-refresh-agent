<script lang="ts">
  import { getRun, type RunDetail } from "$lib/api";
  import { onDestroy, tick, untrack } from "svelte";
  import Button from "$lib/ui/Button.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { reviewFile } from "./review-file";
  import { guardReviewDialog } from "./review-dialog.svelte";

  let { open = $bindable(), detail, editId }: {
    open: boolean; detail: RunDetail; editId: string;
  } = $props();

  const uid = $props.id();
  const controller = new AbortController();
  onDestroy(() => controller.abort());
  const preparedAt = new Date().toISOString();
  const initial = untrack(() => detail);
  let snapshot = $state.raw(initial);
  let question = $state("");
  let busy = $state(false);
  let warning = $state("");
  let saved = $state(false);
  const dismiss = guardReviewDialog(() => !saved && !!question.trim(), () => busy, () => (open = false));
  let message = $state<HTMLElement>();
  const text = $derived(reviewFile(snapshot, editId, question, preparedAt));
  const editNumber = $derived(snapshot.hunks.findIndex(h => h.id === editId) + 1);

  async function download() {
    if (busy) return;
    busy = true;
    warning = "";
    saved = false;
    try {
      const current = await getRun(initial.run.id, controller.signal);
      if (!open || controller.signal.aborted) return;
      if (current.run.workspaceId !== initial.run.workspaceId || current.run.id !== initial.run.id ||
          current.page.id !== initial.page.id || !current.hunks.some(h => h.id === editId)) {
        warning = "The original edit is unavailable. Close this window and reopen the review.";
        return;
      }
      if (reviewFile(current, editId, question, preparedAt) !== text) {
        snapshot = current;
        warning = "This edit changed. Check the updated preview, then download again.";
        return;
      }
      const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `review-edit-${editNumber}.txt`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      saved = true;
    } catch {
      warning = "Couldn’t confirm the saved edit. Check your connection and try again.";
    } finally {
      busy = false;
      if (warning) {
        await tick();
        message?.focus();
      }
    }
  }
</script>

<Modal title="Export one edit" testid="review-file" width="680px" bind:open onrequestclose={dismiss}>
  <div class="body">
    <p>Review the exact text below for private details before sharing. This saves a file on your device. Nothing is sent to the reviewer.</p>
    <label for="{uid}-ask">Question for the reviewer <span class="muted">Optional</span></label>
    <textarea id="{uid}-ask" bind:value={question} maxlength="500" rows="2" placeholder="Which offer applies to this plan?"
      disabled={busy} oninput={() => (saved = false)}></textarea>
    {#if warning}<p class="warn-text" role="alert" tabindex="-1" bind:this={message}>{warning}</p>{/if}
    <textarea class="preview" data-testid="review-text" aria-label="File preview" rows="15" readonly value={text}></textarea>
    {#if saved}<p class="ok-text" role="status">Download started. Your review is unchanged.</p>{/if}
  </div>
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={dismiss}>{saved ? "Done" : "Cancel"}</Button>
    <Button variant="primary" {busy} data-testid="download-edit" onclick={download}>Download .txt</Button>
  {/snippet}
</Modal>

<style>
  .body { display: grid; gap: var(--s-3); min-width: 0; }
  label { font-weight: 600; }
  label span { font-size: var(--t-meta); font-weight: 400; }
  textarea { width: 100%; min-width: 0; font: inherit; }
  .preview {
    white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: var(--s-3);
    border: 1px solid var(--line); border-radius: var(--r-1); background: var(--canvas);
    line-height: 1.55; max-height: 40dvh; overflow: auto; resize: vertical;
  }
</style>
