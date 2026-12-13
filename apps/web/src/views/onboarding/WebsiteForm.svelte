<script lang="ts">
  import { onDestroy } from "svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { ApiError, createWorkspace, errorMessage } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import SampleReview from "./SampleReview.svelte";
  import ModelReadiness from "./ModelReadiness.svelte";
  import Button from "$lib/ui/Button.svelte";

  let { canCancel }: { canCancel: boolean } = $props();
  const uid = $props.id();
  let site = $state("");
  let name = $state("");
  let sitemap = $state("");
  let practice = $state(false);
  let queueBlocked = $state(false);
  let optionsOpen = $state(false);
  let busy = $state(false);
  let error = $state("");
  let existingId = $state<string | null>(null);

  let disposed = false;
  onDestroy(() => { disposed = true; });

  function websiteAddress(value: string): string {
    const raw = value.trim();
    let url: URL;
    try {
      url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    } catch {
      throw new Error("Enter a website address, such as example.com.");
    }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Use a public HTTP or HTTPS website address without sign-in details.");
    }
    return url.origin + (url.pathname === "/" ? "" : url.pathname);
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || queueBlocked) return;
    error = "";
    existingId = null;
    busy = true;
    try {
      const siteUrl = websiteAddress(site);
      const result = await createWorkspace({ siteUrl, name: name.trim() || undefined, sitemapUrl: sitemap.trim() || undefined });
      if (disposed) void workspace.reload();
      else router.go("inbox", null, { ws: result.workspaceId, setup: "progress" });
    } catch (err) {
      if (err instanceof ApiError && err.code === "workspace_exists" && err.details && typeof err.details === "object" && "workspaceId" in err.details && typeof err.details.workspaceId === "string") {
        existingId = err.details.workspaceId;
        error = "This website already has a workspace.";
      } else {
        error = errorMessage(err);
      }
    } finally {
      busy = false;
    }
  }
</script>

<section class="setup" aria-labelledby="{uid}-h" data-testid="website-onboarding">
  <header>
    <h1 id="{uid}-h" class="display">{canCancel ? "Add a website" : "Connect your website"}</h1>
    <p>Find outdated pages and compare proposed edits with the original sources. You decide what to publish.</p>
  </header>
  <div class="layout">
    <form onsubmit={submit} oninput={() => { error = ""; existingId = null; }} class="form">
      <div class="field">
        <label for="{uid}-site">Website address</label>
        <input id="{uid}-site" type="text" inputmode="url" autocomplete="url" autocapitalize="none" spellcheck="false"
          placeholder="example.com" required bind:value={site} aria-describedby="{uid}-site-hint" data-testid="onboarding-site" />
        <span id="{uid}-site-hint" class="hint">Paste a home or article URL. We’ll scan its site and skip query parameters and fragments.</span>
      </div>
      <details bind:open={optionsOpen}>
        <summary>Workspace name and sitemap <span class="hint">Optional</span></summary>
        <div class="advanced">
          <label class="field" for="{uid}-name">
            <strong>Workspace name</strong>
            <input id="{uid}-name" type="text" bind:value={name} placeholder="Website hostname by default" />
          </label>
          <div class="field">
            <label for="{uid}-sitemap">Sitemap URL</label>
            <input id="{uid}-sitemap" type="url" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false"
              bind:value={sitemap} placeholder="https://example.com/sitemap.xml"
              aria-describedby="{uid}-sitemap-hint" oninvalid={() => (optionsOpen = true)} />
            <span id="{uid}-sitemap-hint" class="hint">Leave blank for automatic sitemap discovery.</span>
          </div>
        </div>
      </details>
      {#if error}
        <div class="error" role="alert">
          <p>{error}</p>
          {#if existingId}<a href={router.href("inbox", null, { ws: existingId })}>Open existing workspace</a>{/if}
        </div>
      {/if}
      <div class="provider">
        <ModelReadiness purpose="scan" bind:blocked={queueBlocked} />
        <p class="hint">The scan uses no model calls. You’ll see imported pages and choose what to send to the model.</p>
      </div>
      <div class="actions">
        <Button type="submit" variant="primary" {busy} disabled={queueBlocked} data-testid="onboarding-create">{busy ? "Starting scan…" : "Create workspace"}</Button>
        {#if canCancel}<Button variant="ghost" disabled={busy} onclick={() => router.setQuery({ setup: null })}>Cancel</Button>{/if}
      </div>
      <button type="button" class="sample" aria-haspopup="dialog" disabled={busy} onclick={() => (practice = true)}>
        <span><strong>Try a sample review</strong><span class="hint">Two edits · No website or model needed</span></span>
        <span aria-hidden="true">→</span>
      </button>
    </form>
    <section class="next" aria-labelledby="{uid}-next">
      <svg class="journey" viewBox="0 0 340 122" aria-hidden="true" fill="none">
        <defs>
          <pattern id="{uid}-grid" width="9" height="9" patternUnits="userSpaceOnUse">
            <rect width="1.5" height="1.5" fill="var(--signal-line)" />
          </pattern>
        </defs>
        <rect width="340" height="122" fill="url(#{uid}-grid)" />
        <g stroke="var(--ink)" stroke-width="2">
          <rect x="34" y="28" width="92" height="66" rx="5" fill="var(--surface)" />
          <path d="M34 44h92M42 36h4m3 0h4m3 0h4M46 56h41m-41 8h68m-68 8h60m-60 8h36" />
          <path d="M202 25h77l14 14v65h-91z" fill="var(--signal)" />
          <path d="M196 19h77l14 14v65h-91z" fill="var(--surface)" />
          <path d="M273 19v14h14M208 37h40m-40 10h66m-66 30h36" />
          <path stroke="var(--signal-line)" stroke-width="13" d="M206 62h66" />
          <path d="M208 62h56" />
        </g>
        <path fill="var(--signal)" d="M136 58h4v6h-4zm8 0h6v6h-6zm10 0h18v-6h-6v-6h6v6h6v6h6v6h-6v6h-6v6h-6v-6h6v-6h-18z" />
        <circle cx="284" cy="84" r="17" fill="var(--ink)" />
        <path d="m276 84 6 6 10-12" stroke="var(--surface)" stroke-width="3" />
      </svg>
      <h2 id="{uid}-next">What happens next</h2>
      <ol>
        <li><strong>Crawl the website</strong><p>The crawler reads public pages and respects your robots.txt rules.</p></li>
        <li><strong>Choose your sources</strong><p>Check the imported text before building a profile from up to eight pages.</p></li>
        <li><strong>Review the first refresh</strong><p>You choose when to draft changes and which edits to publish.</p></li>
      </ol>
    </section>
  </div>
</section>

{#if practice}
  <Modal title="Sample review" width="760px" bind:open={practice} testid="sample-modal">
    <SampleReview onfinish={() => (practice = false)} />
  </Modal>
{/if}

<style>
  .setup { max-width: 1040px; margin: 0 auto; padding: clamp(32px, 6vh, 72px) clamp(20px, 5vw, 64px); }
  header { max-width: 60ch; margin-bottom: var(--s-7); }
  header h1 { font-size: clamp(2.125rem, 4vw, 3.25rem); line-height: 1.06; }
  header p { margin-top: var(--s-3); font-size: var(--t-read); line-height: var(--lh-read); color: var(--text-2); }
  .layout { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(200px, 1fr); gap: clamp(24px, 5vw, 64px); align-items: start; }
  .form { display: grid; gap: var(--s-5); padding: clamp(20px, 3vw, 32px); background: var(--surface); border: 1px solid var(--line-strong); border-top: 2px solid var(--ink); border-radius: var(--r-2); box-shadow: var(--z-1); }
  .field, .advanced { display: grid; gap: var(--s-2); }
  .field input { width: 100%; min-width: 0; min-height: 44px; font-size: var(--t-read); }
  .hint, .next p { font-size: var(--t-meta); line-height: var(--lh-meta); color: var(--text-2); }
  strong, .field label { font-weight: 600; }
  details { border-block: 1px solid var(--line); }
  summary { padding: var(--s-3) 0; cursor: pointer; }
  summary .hint { margin-left: var(--s-1); }
  .advanced { padding-bottom: var(--s-4); gap: var(--s-4); }
  .sample {
    display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); width: 100%;
    padding: var(--s-4) 0 0; text-align: left; border: 0; border-top: 1px solid var(--line);
    min-height: 44px; background: none;
  }
  .sample .hint { display: block; margin-top: 2px; }
  .sample:hover strong { text-decoration: underline; text-underline-offset: 3px; }
  .sample span[aria-hidden] { font-size: 20px; }
  .provider { display: grid; gap: var(--s-2); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
  .actions :global(button) { min-height: 40px; }
  @media (pointer: coarse) { .actions :global(button) { min-height: 44px; } }
  .error { padding: var(--s-3); background: var(--bad-tint); border-left: 2px solid var(--bad-fill); overflow-wrap: anywhere; }
  .error a { display: inline-block; margin-top: var(--s-2); font-weight: 500; }
  .journey { display: block; width: 100%; max-width: 340px; margin-bottom: var(--s-5); border-radius: var(--r-2); background: var(--signal-tint); }
  .next h2 { margin-bottom: var(--s-4); }
  ol { display: grid; gap: var(--s-5); margin: 0; padding: 0; list-style: none; }
  li { position: relative; padding-left: 40px; }
  li::before {
    content: counter(list-item, decimal-leading-zero);
    font-variant-numeric: tabular-nums;
    font-weight: 550;
    color: var(--signal-ink);
    position: absolute;
    left: 0;
    top: -3px;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    background: var(--signal-tint);
    border-radius: var(--r-1);
  }
  li p { margin-top: var(--s-1); max-width: 36ch; }
  @media (max-width: 680px) {
    .setup { padding: var(--s-7) var(--s-4); }
    header { margin-bottom: var(--s-6); }
    .layout { grid-template-columns: minmax(0, 1fr); }
  }
</style>
