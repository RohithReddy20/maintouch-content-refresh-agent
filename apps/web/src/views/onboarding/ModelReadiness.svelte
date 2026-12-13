<script lang="ts">
  import { getApiHealth } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";

  let { blocked = $bindable(false) }: { blocked?: boolean } = $props();
  const health = resource(getApiHealth);
  $effect(() => { void health.load(); });
  const provider = $derived(health.data?.llm);
  const readiness = $derived(provider?.readiness);
  const names: Record<string, string> = { cli: "Claude CLI", claude: "Claude CLI", codex: "Codex CLI", gemini: "Gemini CLI", anthropic: "Anthropic API", mock: "Test provider" };
  const stateLabel = $derived(readiness?.status === "ready" ? "Ready" : readiness?.status === "unavailable" ? "Unavailable" : "Unverified");
  const worker = $derived(health.data?.worker);
  const queueOffline = $derived(worker && (!worker.enabled || worker.started === false));
  $effect(() => { blocked = !!queueOffline || (!worker?.started || worker.workersRunning !== false) && readiness?.status === "unavailable"; });
  const separateWorker = $derived(worker?.started && worker.workersRunning === false);
</script>

<div class="model" data-testid="model-readiness">
  {#if health.error}
    <ErrorNotice error={health.error} retry={health.load} />
  {:else if provider}
    <div class="head">
      <span class="muted">Model provider</span>
      <strong>{provider.provider ? names[provider.provider] ?? provider.provider : "None configured"}</strong>
      {#if readiness}<span class="status" title={readiness.detail}><i class:ok={readiness.status === "ready"} class:bad={readiness.status === "unavailable"} aria-hidden="true"></i>{stateLabel}</span>{/if}
    </div>
    {#if readiness && readiness.status !== "ready"}
      <p>{readiness.detail}</p>
    {/if}
    {#if queueOffline}<p class="worker">Start the workflow engine to queue website setup.</p>
    {:else if separateWorker}<p class="worker">The API queues setup for a separate background worker.</p>{/if}
    {#if queueOffline || separateWorker || readiness?.status !== "ready"}
      <button class="again" type="button" onclick={health.load} disabled={health.loading}>Check again</button>
    {/if}
  {:else}
    <p role="status">Checking the model provider…</p>
  {/if}
</div>

<style>
  .model { font-size: var(--t-meta); line-height: var(--lh-meta); }
  .head { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--s-1) var(--s-2); }
  strong { font-weight: 600; }
  .status { display: inline-flex; gap: var(--s-1); align-items: center; color: var(--text-2); }
  .status i { width: 7px; height: 7px; border: 1px solid var(--review-ring); }
  .status i.ok { background: var(--ok-fill); border-color: var(--ok-fill); }
  .status i.bad { background: var(--bad-fill); border-color: var(--bad-fill); }
  p { color: var(--text-2); margin-top: var(--s-1); }
  .worker { color: var(--review); }
  .again { min-height: 32px; padding: 0; border: 0; background: transparent; text-decoration: underline; text-underline-offset: 3px; }
  @media (pointer: coarse) { .again { min-height: 44px; } }
</style>
