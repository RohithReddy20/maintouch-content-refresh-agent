<script lang="ts">
  import { untrack } from "svelte";
  import { errorMessage, type HunkView, type ReviewConfirmation } from "$lib/api";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { guardReviewDialog } from "./review-dialog.svelte";

  let { open = $bindable(), hunk, allowed, submit, ondecided }: {
    open: boolean; hunk: HunkView; allowed: boolean;
    submit: (decision: ReviewConfirmation) => Promise<void>; ondecided: () => void;
  } = $props();
  const uid = $props.id();
  const original = untrack(() => hunk);
  const decision = original.exception!;
  let reason = $state("");
  let saving = $state(false);
  const dismiss = guardReviewDialog(() => !!reason.trim(), () => saving, () => (open = false));
  let error = $state<unknown>(null);
  const outdated = $derived(!allowed || original.reviewVersion !== hunk.reviewVersion || original.id !== hunk.id || hunk.effectiveText !== original.effectiveText ||
    !hunk.exception?.required || hunk.exception.fingerprint !== decision.fingerprint);

  async function confirm() {
    if (saving || outdated || !reason.trim()) return;
    saving = true;
    error = null;
    try {
      await submit({ fingerprint: decision.fingerprint, reason: reason.trim() });
      open = false;
      ondecided();
    } catch (err) {
      error = err;
    } finally {
      saving = false;
    }
  }
</script>

<Modal title="Review disputed wording" width="680px" testid="exception-modal" bind:open onrequestclose={dismiss}>
  <form id="{uid}-confirm" onsubmit={event => { event.preventDefault(); confirm(); }}>
    <div>
      <h3>Wording you would approve</h3>
      <p class="wording">{original.effectiveText}</p>
    </div>
    {#each decision.concerns as concern}
      <section>
        <strong>{concern.text}</strong>
        <p>{concern.reason}</p>
        {#if concern.quote}<blockquote>“{concern.quote}”</blockquote>{/if}
        {#if concern.sourceUrl}<ExternalLink href={concern.sourceUrl}>Open source ↗</ExternalLink>{/if}
      </section>
    {/each}
    {#if !decision.concerns.length}
      <p>The basis of the earlier sign-off changed. Check the wording against the current source before approving again.</p>
    {/if}
    <div class="field">
      <label for="{uid}-reason">What did you check before approving?</label>
      <textarea id="{uid}-reason" bind:value={reason} rows="3" maxlength="500" required
        disabled={saving || outdated} aria-describedby="{uid}-help" placeholder="Name the source or the person who confirmed this wording."></textarea>
      <p id="{uid}-help" class="meta">The reason stays in this website’s review history. Approval leaves the evidence warning in place.</p>
    </div>
    {#if outdated && !saving}
      <p class="bad-text" role="alert">The review changed in another tab. Cancel and inspect the latest wording and evidence.</p>
    {:else if error}
      <p class="bad-text" role="alert">{errorMessage(error)}</p>
    {/if}
  </form>
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={dismiss}>Cancel</Button>
    <Button type="submit" form="{uid}-confirm" variant="primary" data-testid="exception-confirm"
      disabled={outdated || !reason.trim()} busy={saving}>Approve with reason</Button>
  {/snippet}
</Modal>

<style>
  form, section, .field { display: grid; min-width: 0; overflow-wrap: anywhere; }
  form { gap: var(--s-4); }
  section, .field { gap: var(--s-2); }
  label, h3 { font-weight: 600; }
  .wording { font-size: var(--t-read); white-space: pre-wrap; line-height: var(--lh-read); margin-top: var(--s-2); }
  section { background: var(--review-tint); border-left: 3px solid var(--review-ring); padding: var(--s-3); border-radius: var(--r-1); }
  blockquote { margin: 0; color: var(--text-2); white-space: pre-wrap; }
  .meta { color: var(--text-2); }
  textarea { min-width: 0; width: 100%; resize: vertical; }
</style>
