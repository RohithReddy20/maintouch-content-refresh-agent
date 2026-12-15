<script lang="ts">
  import { errorMessage, updateCallLimit, type DailyCallLimit } from "$lib/api";
  import { int } from "$lib/format";
  import Button from "$lib/ui/Button.svelte";
  let { ws, current, reload }: { ws: string; current: DailyCallLimit; reload: () => Promise<void> } = $props();
  let editing = $state(false);
  let value = $state<number | undefined>();
  let expected = $state<number | null>(null);
  let busy = $state(false);
  let error = $state("");
  let saved = $state(false);
  let checking = $state(false);
  let paused = $derived(current.limit !== null && current.used >= current.limit);

  async function check() {
    if (busy || checking || editing) return;
    checking = true;
    try { await reload(); } finally { checking = false; }
  }

  function edit() {
    expected = current.limit;
    value = expected ?? undefined;
    error = "";
    saved = false;
    editing = true;
  }

  async function save(limit: number | null) {
    if (busy || limit === expected) return;
    busy = true;
    error = "";
    try {
      await updateCallLimit(ws, limit, expected);
      editing = false;
      saved = true;
    } catch (err) {
      error = errorMessage(err);
    } finally {
      await reload();
      busy = false;
    }
  }
</script>

<svelte:window onfocus={check} />

<section class="limit" data-testid="daily-limit" aria-label="Daily model request limit">
  <div class="line">
    <h3>Daily model requests</h3>
    {#if !editing}
      <div class="buttons">
        <Button size="sm" variant="ghost" onclick={check} disabled={busy} busy={checking}>Recheck usage</Button>
        <Button size="sm" onclick={edit} disabled={busy || checking}>{current.limit === null ? "Set limit" : "Change limit"}</Button>
      </div>
    {/if}
  </div>
  <p class:paused>
    <strong class="num">{int(current.used)}{current.limit === null ? " used · No limit" : ` of ${int(current.limit)} used`}</strong>
    {#if paused} · {current.limit === 0 ? "Paused until changed" : "Limit reached"}
    {:else if current.limit !== null} · {int(current.limit - current.used)} left{/if}
  </p>
  <p class="note">Site requests for {current.day}, counted since tracking was enabled. Resets at 00:00 UTC. Failed attempts, repairs and fallbacks count separately, even when grouped in the ledger.</p>
  {#if editing}
    <form onsubmit={e => { e.preventDefault(); if (value !== undefined) void save(value); }}>
      <label>Requests per day
        <input type="number" inputmode="numeric" min="0" max="2147483647" step="1" required bind:value disabled={busy} />
      </label>
      <p class="note">Set zero to pause new requests. Work in progress can stop at the next request. The limit covers requests made by this app. Provider retries, token usage and charges can vary.</p>
      {#if current.limit !== expected}
        <p role="alert">The limit changed elsewhere. Cancel and reopen to use the new value.</p>
      {:else}
        {#if error}<p role="alert">{error}</p>{/if}
        {#if value !== undefined && value > 0 && value <= current.used}
          <p>Today’s usage already meets this limit. New requests will pause.</p>
        {/if}
      {/if}
      <div class="buttons">
        <Button variant="primary" type="submit" {busy} disabled={current.limit !== expected || value === undefined || value === expected}>Save limit</Button>
        {#if expected !== null}
          <Button disabled={busy || current.limit !== expected} onclick={() => save(null)}>Remove limit</Button>
        {/if}
        <Button variant="ghost" disabled={busy} onclick={() => editing = false}>Cancel</Button>
      </div>
    </form>
  {/if}
  {#if saved && !busy}<p role="status">Limit saved.</p>{/if}
</section>

<style>
  .limit, form { display: grid; gap: var(--s-2); }
  .limit { padding-block: var(--s-3); border-block: 1px solid var(--line); }
  h3 { font-size: var(--t-ui); }
  .line, .buttons, label { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
  .line { justify-content: space-between; }
  .note { max-width: var(--measure); color: var(--text-2); }
  form { margin-top: var(--s-2); }
  input { width: 9rem; padding: var(--s-2); border: 1px solid var(--line-strong); border-radius: 6px; }
  .paused, [role="alert"] { color: var(--review); }
</style>
