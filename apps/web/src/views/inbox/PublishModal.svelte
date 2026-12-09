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

  /**
   * Publish is external, so it gets a dialog that names the destination, what's included and excluded, and that a
   * repeat is safe; the confirm button names the act (research-products.md "Publish and rollback"). Mounted only while
   * open, so every opening starts fresh. The Modal becomes a bottom sheet under 640px.
   */
  let { open = $bindable(), detail, onchanged }: { open: boolean; detail: RunDetail; onchanged: () => void } = $props();

  const uid = $props.id();
  const runId = $derived(detail.run.id);
  // The state when the dialog opened: after our own publish the run moves on, and that must not read as "already published".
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
  const remote = $derived(healthOf("github_pr")?.mode === "remote");

  function destination(type: CmsAdapterType): { name: string; where: string } {
    const d = healthOf(type)?.details ?? {};
    if (type === "github_pr") {
      return remote
        ? { name: "GitHub pull request", where: typeof d.repo === "string" ? d.repo : "the configured repository" }
        : { name: "Local git mirror", where: "Merged on a refresh branch. No remote repository is configured." };
    }
    return { name: "Signed webhook", where: typeof d.url === "string" ? (d.loopback === true ? `${d.url} (loopback receiver)` : d.url) : "the configured receiver" };
  }

  const act = $derived(adapter === "webhook" ? "Send to webhook" : remote ? "Open pull request" : "Merge into git mirror");
  const repeatLine = $derived(
    adapter === "webhook"
      ? "Publishing again with the same edits won't send a second delivery."
      : remote
        ? "Publishing again with the same edits won't open a second pull request."
        : "Publishing again with the same edits won't merge a second time.",
  );

  /** No approved or edited edit yet: the API answers 422 publish_error. */
  const nothingApproved = $derived(preview.error instanceof ApiError && preview.error.status === 422);
  const excluded = $derived(preview.data ? Math.max(0, detail.hunks.length - preview.data.approved) : 0);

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

<Modal bind:open title="Publish this refresh" width="760px" testid="publish-modal">
  <div class="body">
    <fieldset disabled={!!result}>
      <legend>Destination</legend>
      {#each ["github_pr", "webhook"] as const as type (type)}
        {@const h = healthOf(type)}
        {@const d = destination(type)}
        <label class="adapter" class:on={adapter === type}>
          <input type="radio" name="{uid}-adapter" value={type} bind:group={adapter} data-testid="publish-adapter-{type}" />
          <span class="adapter-text">
            <span class="name">{d.name}{#if health.data?.activeAdapter === type}<span class="default">, workspace default</span>{/if}</span>
            <span class="where">{d.where}</span>
            {#if h && !h.ok}<span class="bad-text">Not reachable{h.error ? `: ${h.error}` : ""}. Fix it in Runs & reliability.</span>{/if}
          </span>
        </label>
      {/each}
    </fieldset>

    {#if requestError}
      <div class="api-error" role="alert">
        <p>Couldn't publish: {sentence(errorMessage(requestError))}.</p>
        {#if requestError instanceof ApiError}<p class="meta"><span class="num">{requestError.status || "No response"}</span> <code>{requestError.code}</code></p>{/if}
      </div>
    {/if}

    {#if result}
      <section class="result" data-testid="publish-result" data-already-published={String(result.alreadyPublished)} role="status" aria-live="polite">
        <p class="result-head">
          {#if result.alreadyPublished}
            <strong>Already published.</strong> This run was published before, so nothing new was started.
          {:else if publication?.status === "published"}
            <span class="px ok" aria-hidden="true"></span><strong>Published</strong> <span class="muted">{relTime(publication.publishedAt)}</span>
          {:else if publication?.status === "failed"}
            <span class="px bad" aria-hidden="true"></span><strong class="bad-text">Publishing failed.</strong>{#if publication.error}{" "}{sentence(publication.error)}{/if}
          {:else if publication?.status === "rolled_back"}
            <strong>Rolled back</strong> <span class="muted">{relTime(publication.rolledBackAt)}</span>
          {:else}
            <strong>Publishing…</strong> <span class="muted">The worker is shipping the approved edits.</span>
          {/if}
        </p>
        {#if publication}
          <dl>
            {#if refs?.prUrl}<dt>Pull request</dt><dd><ExternalLink href={refs.prUrl}>#{refs.prNumber ?? ""}</ExternalLink></dd>{/if}
            {#if refs?.mergeSha}<dt>Merge commit</dt><dd><code title={refs.mergeSha}>{shortSha(refs.mergeSha)}</code></dd>{/if}
            {#if refs?.commitSha}<dt>Commit</dt><dd><code title={refs.commitSha}>{shortSha(refs.commitSha)}</code></dd>{/if}
            {#if refs?.branch}<dt>Branch</dt><dd><code>{refs.branch}</code></dd>{/if}
            {#if refs?.deliveryId}<dt>Delivery</dt><dd><code>{refs.deliveryId}</code></dd>{/if}
            {#if publication.externalRef && !refs?.mergeSha && !refs?.prUrl && !refs?.deliveryId}<dt>Reference</dt><dd><code>{publication.externalRef}</code></dd>{/if}
          </dl>
          <p class="meta muted">It stays on the run under Publications, where you can roll it back.</p>
        {/if}
      </section>
    {/if}

    <section class="preview" data-testid="publish-preview" aria-labelledby="{uid}-pv">
      <h3 id="{uid}-pv" class="visually-hidden">What ships</h3>
      {#if nothingApproved}
        <p class="calm">Nothing is approved yet. Approve at least one edit; only approved and edited edits ship.</p>
      {:else if preview.error}
        <ErrorNotice error={preview.error} retry={preview.load} />
      {:else if !preview.data}
        <Loading label="Rendering what would ship" />
      {:else}
        {@const p = preview.data}
        <p class="summary">
          <strong><span class="num">{plural(p.approved, "edit")}</span> included, <span class="num">{excluded}</span> excluded.</strong>
          {#if p.pending}{plural(p.pending, "edit is", "edits are")} still pending; only approved edits ship.{/if}
        </p>
        <p class="meta">Lands in <code class="target">{p.target}</code></p>
        {#if alreadyShipping && !result}
          <p class="calm">This run is already {detail.run.state}. {repeatLine}</p>
        {:else if p.problems.length}
          <div class="problems" role="alert">
            <p><strong>Publishing is blocked.</strong> Fix these first:</p>
            <ul>{#each p.problems as pr, i (i)}<li>{sentence(pr)}</li>{/each}</ul>
          </div>
        {/if}
        {#if p.warnings.length}
          <ul class="warnings">{#each p.warnings as w, i (i)}<li>{sentence(w)}</li>{/each}</ul>
        {/if}
        {#if result}
          <details>
            <summary>Show the file diff</summary>
            <UnifiedDiff diff={p.diff} />
          </details>
        {:else}
          <p class="meta muted">{repeatLine} Key <code class="key">{p.idempotencyKey}</code></p>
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
      <Button variant="primary" busy={requesting} disabled={!canConfirm} data-testid="publish-confirm" onclick={confirm}>{act}</Button>
    {/if}
  {/snippet}
</Modal>

<style>
  .body {
    display: grid;
    gap: var(--s-4);
    min-width: 0;
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
    gap: var(--s-2);
    min-width: 0;
  }
  legend {
    padding: 0;
    margin-bottom: var(--s-2);
    font-weight: 600;
  }
  .adapter {
    display: flex;
    align-items: flex-start;
    gap: var(--s-2);
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--line-strong);
    border-radius: var(--r-2);
    background: var(--surface);
    cursor: pointer;
    min-width: 0;
    transition: border-color var(--d-hover) var(--ease-out);
  }
  .adapter.on {
    border-color: var(--ink);
    box-shadow: inset 0 0 0 1px var(--ink);
  }
  .adapter input {
    margin-top: 2px;
    flex: none;
  }
  .adapter-text {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .name {
    font-weight: 600;
  }
  .default {
    font-weight: 400;
    color: var(--text-2);
  }
  .where,
  .bad-text {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    overflow-wrap: anywhere;
  }
  .where {
    color: var(--text-2);
  }
  .bad-text {
    color: var(--bad);
  }
  .preview {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  .summary {
    max-width: var(--measure);
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--text-2);
  }
  .target,
  .key {
    overflow-wrap: anywhere;
  }
  details summary {
    width: fit-content;
    margin-bottom: var(--s-2);
    cursor: pointer;
    font-size: var(--t-meta);
  }
  .calm {
    padding: var(--s-2) var(--s-3);
    background: var(--wash);
    border-radius: var(--r-2);
    color: var(--text-2);
  }
  .problems,
  .api-error {
    padding: var(--s-2) var(--s-3);
    background: var(--bad-tint);
    border: 1px solid var(--bad-line);
    border-radius: var(--r-2);
    color: var(--bad);
  }
  .problems ul,
  .warnings {
    margin: 0;
    padding-left: var(--s-5);
  }
  .warnings {
    color: var(--review);
    font-size: var(--t-meta);
  }
  .result {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-4);
    background: var(--canvas);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .result-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2);
  }
  .px {
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .px.ok {
    background: var(--ok-fill);
  }
  .px.bad {
    background: var(--bad-fill);
  }
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: var(--s-1) var(--s-4);
    margin: 0;
  }
  dt {
    color: var(--text-2);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
