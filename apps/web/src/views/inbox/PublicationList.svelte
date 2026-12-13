<script lang="ts">
  import { ApiError, errorMessage, rollbackRun, type Publication, type RollbackResult, type RunDetail } from "$lib/api";
  import { dateTime, relTime, shortSha } from "$lib/format";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { publicationLabel, publicationRefs, sentence } from "./logic";

  /**
   * This run's publications, newest first: the persistent record of what shipped (a toast only points here). Roll back
   * starts from the live row; its dialog says exactly what will happen (research-products.md "Publish and rollback").
   */
  let { detail, readOnly = false, onchanged }: { detail: RunDetail; readOnly?: boolean; onchanged: () => void } = $props();

  const pubs = $derived(detail.publications);
  const livePub = $derived(pubs.find((p) => p.status === "published") ?? null);

  const TONE = { published: "ok", failed: "bad", rolled_back: "idle", pending: "idle" } as const;

  function destination(p: Publication): string {
    const refs = publicationRefs(p);
    if (p.adapterType === "github_pr") return refs.mode === "remote" ? "GitHub pull request" : "Local git mirror (GitHub adapter)";
    return "Signed webhook";
  }

  const preVersion = (p: Publication) => detail.versions.find((v) => v.source === "pre_publish" && v.cmsPublicationId === p.id) ?? null;

  let confirmOpen = $state(false);
  let busy = $state(false);
  let error = $state<unknown>(null);
  let result = $state<RollbackResult | null>(null);
  /** The pre-publish snapshot a rollback restores (a rollback saves its text as a new version). */
  const restored = $derived.by(() => {
    const id = result?.publicationId;
    return id ? (detail.versions.find((v) => v.source === "pre_publish" && v.cmsPublicationId === id) ?? null) : null;
  });

  async function rollback() {
    if (!livePub) return;
    busy = true;
    error = null;
    try {
      result = await rollbackRun(detail.run.id, { publicationId: livePub.id });
      confirmOpen = false;
      const refs = result.publication ? publicationRefs(result.publication) : null;
      const ref = refs?.revertSha ?? result.rollbackRef;
      toast.push({ tone: "ok", title: result.publication ? publicationLabel(result.publication) : "Rollback recorded", body: ref ? `Recorded on the run's publication, ${shortSha(ref)}.` : undefined });
      onchanged();
    } catch (err) {
      error = err;
    } finally {
      busy = false;
    }
  }

  const resultRef = $derived.by(() => {
    if (!result) return null;
    const refs = result.publication ? publicationRefs(result.publication) : null;
    return refs?.revertSha ?? refs?.rollbackDeliveryId ?? result.rollbackRef;
  });
</script>

<section class="pubs" aria-labelledby="pubs-h">
  <h2 id="pubs-h">Publications</h2>
  <p class="muted">These records show actions at the destination. They don’t verify the public site.
    {#if detail.page.cooldown?.inCooldown}Automatic refreshes pause for {detail.page.cooldown.daysRemaining} more days after delivery.{/if}
  </p>
  <ul>
    {#each pubs as p (p.id)}
      {@const r = publicationRefs(p)}
      <li class="pub">
        <div class="main">
          <p class="status {TONE[p.status]}">
            <span class="px" aria-hidden="true"></span>
            <strong>{publicationLabel(p)}</strong>
            {#if p.publishedAt}<span class="when" title={dateTime(p.publishedAt)}>{relTime(p.publishedAt)}</span>{/if}
          </p>
          <p class="dest">{destination(p)}</p>
          <p class="refs">
            {#if r.prUrl}<ExternalLink href={r.prUrl}>Pull request #{r.prNumber ?? ""}</ExternalLink>{/if}
            {#if r.mergeSha}<span>Merge commit <code title={r.mergeSha}>{shortSha(r.mergeSha)}</code></span>{/if}
            {#if r.branch}<span>Branch <code>{r.branch}</code></span>{/if}
            {#if r.deliveryId}<span>Delivery <code>{r.deliveryId}</code></span>{/if}
            {#if !r.prUrl && !r.mergeSha && !r.deliveryId && p.externalRef}<span>Reference <code>{p.externalRef}</code></span>{/if}
          </p>
          {#if p.error}<p class="err">{sentence(p.error)}</p>{/if}
          {#if p.rolledBackAt}
            <p class="rolled">
              {publicationLabel(p)} {relTime(p.rolledBackAt)}{#if r.revertSha}, revert commit <code title={r.revertSha}>{shortSha(r.revertSha)}</code>{:else if r.rollbackDeliveryId}, delivery <code>{r.rollbackDeliveryId}</code>{:else if p.rollbackRef}, <code>{p.rollbackRef}</code>{/if}. The publication stays in the history.
            </p>
          {/if}
        </div>
        {#if !readOnly && livePub && p.id === livePub.id}
          <Button variant="danger" data-testid="rollback" disabled={busy} onclick={() => (confirmOpen = true)}>Roll back…</Button>
        {/if}
      </li>
    {/each}
  </ul>

  {#if result}
    <p class="result" data-testid="rollback-result" role="status">
      <strong>{result.publication ? publicationLabel(result.publication) : "Rollback recorded"}.</strong>
      {#if resultRef}Reference <code>{resultRef.startsWith("https://") ? resultRef : shortSha(resultRef)}</code>.{/if}
      {#if restored}The original text is saved in version <span class="num">{restored.version}</span>.{/if}
      Public deployment has not been checked.
    </p>
  {/if}
</section>

{#if livePub}
  {@const r = publicationRefs(livePub)}
  {@const pre = preVersion(livePub)}
  <Modal bind:open={confirmOpen} title="Roll back this publication" width="520px">
    <div class="confirm">
      <p>
        {#if livePub.adapterType === "github_pr" && r.mergeSha}
          This reverts merge commit <code>{shortSha(r.mergeSha)}</code> with a new revert commit on the git mirror's main branch.
        {:else if livePub.adapterType === "github_pr"}
          This closes the original pull request if it is unmerged. If it was merged, a revert pull request still needs review and merging.
        {:else}
          This sends a signed rollback delivery to the webhook receiver.
        {/if}
      </p>
      <p>
        The rollback uses {pre ? `version ${pre.version}, saved ${dateTime(pre.createdAt)}` : "the saved version before this change"}. It stays in the publication history.
      </p>
      {#if error}
        <div class="api-error" role="alert">
          <p>Couldn't roll back: {sentence(errorMessage(error))}.</p>
          {#if error instanceof ApiError && error.code}<p class="meta"><span class="num">{error.status || "No response"}</span> <code>{error.code}</code></p>{/if}
        </div>
      {/if}
    </div>
    {#snippet footer()}
      <Button variant="ghost" disabled={busy} onclick={() => (confirmOpen = false)}>Cancel</Button>
      <Button variant="danger" busy={busy} data-testid="rollback-confirm" onclick={rollback}>Roll back</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .pubs {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  h2 {
    font-size: var(--t-read);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .pub {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--s-3);
    padding: var(--s-3) var(--s-4);
    border-top: 1px solid var(--line);
  }
  .pub:first-child {
    border-top: 0;
  }
  .main {
    display: grid;
    gap: 2px;
    min-width: 0;
    flex: 1 1 16rem;
  }
  .status {
    display: flex;
    align-items: center;
    gap: var(--s-2);
  }
  .px {
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .ok strong {
    color: var(--ok);
  }
  .ok .px {
    background: var(--ok-fill);
  }
  .bad strong {
    color: var(--bad);
  }
  .bad .px {
    background: var(--bad-fill);
  }
  .idle .px {
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .when,
  .dest,
  .rolled {
    color: var(--text-2);
  }
  .dest,
  .refs,
  .rolled,
  .err {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .refs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-3);
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .err {
    color: var(--bad);
  }
  .result {
    padding: var(--s-2) var(--s-3);
    background: var(--surface);
    border: 1px solid var(--ok-line);
    border-radius: var(--r-2);
  }
  .confirm {
    display: grid;
    gap: var(--s-3);
    max-width: var(--measure);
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
