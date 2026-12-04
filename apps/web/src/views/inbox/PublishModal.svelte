<script lang="ts">
  import {
    ApiError,
    errorMessage,
    getCmsHealth,
    getRunPublications,
    previewRun,
    publishRun,
    type CmsAdapterHealth,
    type CmsAdapterType,
    type PublishResult,
    type RunDetail,
  } from "$lib/api";
  import { plural, relTime, shortSha } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { publicationRefs, sentence } from "./logic";
  import UnifiedDiff from "./UnifiedDiff.svelte";

  /** Mounted only while open, so every opening starts fresh. */
  let { open = $bindable(), detail, onchanged }: { open: boolean; detail: RunDetail; onchanged: () => void } = $props();

  const uid = $props.id();
  const runId = $derived(detail.run.id);
  // The state when the modal opened: after our own publish the run moves on, and that must not read as "already published".
  // svelte-ignore state_referenced_locally
  const alreadyShipping = detail.run.state === "publishing" || detail.run.state === "published";

  // svelte-ignore state_referenced_locally
  let adapter = $state<CmsAdapterType>(detail.run.publishAdapter ?? workspace.current?.cmsAdapter ?? "github_pr");

  const health = resource((signal) => getCmsHealth(workspace.id!, signal));
  const preview = resource((signal) => previewRun(runId, adapter, signal));
  const pubs = resource((signal) => getRunPublications(runId, signal));

  $effect(() => {
    health.load();
  });
  $effect(() => {
    preview.load();
  });

  const healthOf = (type: CmsAdapterType): CmsAdapterHealth | undefined => health.data?.adapters.find((a) => a.adapterType === type);

  function adapterLabel(type: CmsAdapterType): string {
    const h = healthOf(type);
    const d = h?.details ?? {};
    if (type === "github_pr") {
      if (h?.mode === "remote") return `GitHub PR: ${typeof d.repo === "string" ? d.repo : "remote repository"}`;
      return "GitHub PR: local git mirror";
    }
    if (d.loopback === true) return "Signed webhook: loopback receiver";
    return typeof d.url === "string" ? `Signed webhook: ${d.url}` : "Signed webhook";
  }

  /** No approved or edited hunk yet: the API answers 422 publish_error. */
  const nothingApproved = $derived(preview.error instanceof ApiError && preview.error.status === 422);

  /* publish */
  let requesting = $state(false);
  let requestError = $state<unknown>(null);
  let result = $state<PublishResult | null>(null);

  async function confirm() {
    requesting = true;
    requestError = null;
    try {
      result = await publishRun(runId, { adapterType: adapter });
      pubs.load();
      onchanged();
    } catch (err) {
      requestError = err;
    } finally {
      requesting = false;
    }
  }

  const publication = $derived.by(() => {
    if (!result) return null;
    const items = pubs.data?.items ?? [];
    return items.find((p) => p.idempotencyKey === result!.idempotencyKey) ?? items[0] ?? null;
  });
  const refs = $derived(publication ? publicationRefs(publication) : null);
  const settled = $derived(publication !== null && publication.status !== "pending");

  // Follow the publication: SSE `publication` / `run.state` for this run, plus a slow poll in case the stream is down.
  $effect(() =>
    live.subscribe(["publication", "run.state"], (e) => {
      if (!result) return;
      if (!e || ("runId" in e && e.runId === runId)) pubs.load();
    }),
  );
  $effect(() => {
    if (!result || settled) return;
    const timer = setInterval(() => pubs.load(), 2500);
    return () => clearInterval(timer);
  });

  const canConfirm = $derived(!result && !requesting && ((preview.data?.ok ?? false) || alreadyShipping));
</script>

<Modal bind:open title="Preview and publish" width="760px" testid="publish-modal">
  <div class="body">
    <fieldset disabled={!!result}>
      <legend class="small">Publish through</legend>
      {#each ["github_pr", "webhook"] as const as type (type)}
        {@const h = healthOf(type)}
        <label class="adapter" class:on={adapter === type}>
          <input type="radio" name="{uid}-adapter" value={type} bind:group={adapter} data-testid="publish-adapter-{type}" />
          <span>
            <span class="name">{adapterLabel(type)}</span>
            {#if h && !h.ok}<span class="xsmall bad-text">Unhealthy{h.error ? `: ${h.error}` : ""}</span>{/if}
            {#if health.data?.activeAdapter === type}<span class="xsmall faint">Workspace default</span>{/if}
          </span>
        </label>
      {/each}
    </fieldset>

    {#if requestError}
      <div class="api-error" role="alert">
        <p>{sentence(errorMessage(requestError))}</p>
        {#if requestError instanceof ApiError}<p class="xsmall muted"><span class="num">{requestError.status || "no response"}</span> <code>{requestError.code}</code></p>{/if}
      </div>
    {/if}

    {#if result}
      <section class="result" data-testid="publish-result" data-already-published={String(result.alreadyPublished)} role="status" aria-live="polite">
        {#if result.alreadyPublished}
          <p><strong>Already published.</strong> A publish was requested for this run before, so nothing new was started.</p>
        {:else}
          <p><strong>Publish requested.</strong> The worker is shipping it now.</p>
        {/if}
        <dl>
          <dt>Idempotency key</dt>
          <dd class="num">{result.idempotencyKey ?? "not assigned yet"}</dd>
          {#if publication}
            <dt>Status</dt>
            <dd>
              {#if publication.status === "published"}
                <span class="ok-text">Published</span> <span class="muted">{relTime(publication.publishedAt)}</span>
              {:else if publication.status === "failed"}
                <span class="bad-text">Failed</span>{#if publication.error}<span class="muted">: {publication.error}</span>{/if}
              {:else if publication.status === "rolled_back"}
                <span class="warn-text">Rolled back</span> <span class="muted">{relTime(publication.rolledBackAt)}</span>
              {:else}
                <span class="warn-text">Publishing</span>
              {/if}
            </dd>
            {#if refs?.branch}<dt>Branch</dt><dd class="num">{refs.branch}</dd>{/if}
            {#if refs?.commitSha}<dt>Commit</dt><dd class="num" title={refs.commitSha}>{shortSha(refs.commitSha)}</dd>{/if}
            {#if refs?.mergeSha}<dt>Merge</dt><dd class="num" title={refs.mergeSha}>{shortSha(refs.mergeSha)}</dd>{/if}
            {#if refs?.prUrl}<dt>Pull request</dt><dd><ExternalLink href={refs.prUrl}>#{refs.prNumber ?? ""}</ExternalLink></dd>{/if}
            {#if refs?.deliveryId}<dt>Delivery</dt><dd class="num">{refs.deliveryId}</dd>{/if}
            {#if publication.externalRef && !refs?.mergeSha && !refs?.prUrl && !refs?.deliveryId}<dt>Reference</dt><dd class="num">{publication.externalRef}</dd>{/if}
          {:else}
            <dt>Status</dt>
            <dd class="muted">Waiting for the publication</dd>
          {/if}
        </dl>
      </section>
    {/if}
    <section class="preview" data-testid="publish-preview" aria-label="What would ship">
      {#if nothingApproved}
        <p class="calm">Approve at least one hunk to preview. Only approved and edited hunks ship.</p>
      {:else if preview.error}
        <ErrorNotice error={preview.error} retry={preview.load} />
      {:else if !preview.data}
        <Loading label="Rendering the preview" />
      {:else}
        {@const p = preview.data}
        <p class="small">
          <span class="num">{p.approved}</span> approved {p.approved === 1 ? "hunk ships" : "hunks ship"}
          {#if p.pending}<span class="muted">· {plural(p.pending, "pending hunk")} {p.pending === 1 ? "stays" : "stay"} out</span>{/if}
          <span class="muted">· lands in</span> <span class="mono target">{p.target}</span>
        </p>
        {#if alreadyShipping && !result}
          <p class="calm">This run is already {detail.run.state}. Publishing again is safe: the idempotency key turns a repeat into a no-op.</p>
        {:else if p.problems.length}
          <div class="problems" role="alert">
            <p class="small"><strong>Publishing is blocked:</strong></p>
            <ul>{#each p.problems as pr, i (i)}<li class="small">{pr}</li>{/each}</ul>
          </div>
        {/if}
        {#if p.warnings.length}
          <ul class="warnings">{#each p.warnings as w, i (i)}<li class="small">{w}</li>{/each}</ul>
        {/if}
        {#if result}
          <details>
            <summary class="small">Show the diff</summary>
            <UnifiedDiff diff={p.diff} />
          </details>
        {:else}
          <p class="xsmall muted">Idempotency key <span class="num key">{p.idempotencyKey}</span></p>
          <UnifiedDiff diff={p.diff} />
        {/if}
      {/if}
    </section>

  </div>

  {#snippet footer()}
    {#if result}
      <Button variant="primary" onclick={() => (open = false)}>Done</Button>
    {:else}
      <Button variant="ghost" onclick={() => (open = false)}>Cancel</Button>
      <Button variant="primary" busy={requesting} disabled={!canConfirm} data-testid="publish-confirm" onclick={confirm}>
        Publish via {adapter === "github_pr" ? "GitHub PR" : "webhook"}
      </Button>
    {/if}
  {/snippet}
</Modal>

<style>
  .body {
    display: grid;
    gap: var(--s-4);
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--s-2);
  }
  legend {
    padding: 0;
    margin-bottom: var(--s-2);
    font-weight: 500;
  }
  .adapter {
    display: flex;
    align-items: flex-start;
    gap: var(--s-2);
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--hair-strong);
    border-radius: var(--r-sm);
    cursor: pointer;
    background: var(--card);
  }
  .adapter.on {
    border-color: var(--act);
    background: var(--act-tint);
  }
  .adapter input {
    margin-top: 3px;
    accent-color: var(--act);
  }
  .adapter > span {
    display: grid;
  }
  .name {
    font-weight: 500;
  }
  .preview {
    display: grid;
    gap: var(--s-2);
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
    margin-bottom: var(--s-2);
  }
  .target {
    overflow-wrap: anywhere;
  }
  .key {
    overflow-wrap: anywhere;
  }
  .calm {
    padding: var(--s-3);
    background: var(--wash);
    border-radius: var(--r-sm);
    color: var(--graphite);
  }
  .problems {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
  }
  .problems ul,
  .warnings {
    margin: 0;
    padding-left: var(--s-5);
  }
  .warnings {
    color: var(--warn);
  }
  .api-error {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--bad);
    background: var(--bad-tint);
    border-radius: var(--r-sm);
  }
  .result {
    padding: var(--s-3) var(--s-4);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    background: var(--canvas);
    display: grid;
    gap: var(--s-2);
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--s-1) var(--s-4);
    margin: 0;
    font-size: var(--t-sm);
  }
  dt {
    color: var(--graphite);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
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
