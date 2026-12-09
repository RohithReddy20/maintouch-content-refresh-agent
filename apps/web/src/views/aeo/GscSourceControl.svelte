<script lang="ts">
  import { gscAuthorizeUrl, setGscMode, syncGsc } from "$lib/api";
  import { dateTime, int, relTime, shortSha } from "$lib/format";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { shortDay } from "./priority";
  import type { GscMode, GscStatusData } from "./types";

  /**
   * Where the prioritizer's clicks, impressions and positions come from. Provenance changes how far every number in the
   * ranked table can be trusted, so the source, its health and its honesty sit right above the table (research-products
   * "GSC toggle").
   */
  let { ws, status, onmodechanged }: { ws: string; status: GscStatusData; onmodechanged: () => void } = $props();

  const GSC_SYNC_QUEUE = "gsc-sync";
  const MODES: { value: GscMode; label: string }[] = [
    { value: "fixture_replay", label: "Fixture replay" },
    { value: "live_oauth", label: "Live GSC OAuth" },
  ];
  const labelOf = (m: GscMode) => MODES.find((o) => o.value === m)?.label ?? m;

  // Follows the API; overridden while a switch is in flight and reset if it fails.
  let mode = $derived(status.mode);
  let modeBusy = $state(false);
  let modeError = $state<unknown>(null);
  let connectBusy = $state(false);
  let connectError = $state<unknown>(null);
  let syncBusy = $state(false);
  let syncError = $state<unknown>(null);
  let syncJob = $state<{ jobId: string | null; status: string; error?: string } | null>(null);

  const rows = $derived(status.rowsBySource);
  const latest = $derived(status.latestWeekBySource);
  const tokenPast = $derived(status.tokenExpiresAt !== null && new Date(status.tokenExpiresAt).getTime() < Date.now());
  const connTone = $derived(status.needsReconnect ? "bad" : status.connected ? "ok" : "idle");
  const connWords = $derived(status.needsReconnect ? "Reconnect needed" : status.connected ? "Connected" : "Not connected");
  const tokenWords = $derived(
    !status.tokenExpiresAt
      ? "No access token"
      : tokenPast
        ? "Token expired, refreshed on the next sync"
        : `Token valid until ${dateTime(status.tokenExpiresAt)}`,
  );
  const connectIsYourMove = $derived(!status.connected || status.needsReconnect);

  async function switchMode(next: GscMode) {
    if (modeBusy || next === status.mode) {
      mode = status.mode;
      return;
    }
    modeBusy = true;
    modeError = null;
    mode = next;
    try {
      await setGscMode(ws, next);
      toast.push({
        tone: "info",
        title: `Search data source switched to ${labelOf(next)}`,
        body:
          next === "live_oauth"
            ? "Priorities now read rows synced from Search Console."
            : "Priorities now read recorded fixture rows, not live traffic.",
      });
      onmodechanged();
    } catch (err) {
      modeError = err;
      mode = status.mode;
    } finally {
      modeBusy = false;
    }
  }

  async function connect() {
    connectBusy = true;
    connectError = null;
    try {
      const { url } = await gscAuthorizeUrl(ws);
      window.location.assign(url);
    } catch (err) {
      connectError = err;
    } finally {
      connectBusy = false;
    }
  }

  async function sync() {
    syncBusy = true;
    syncError = null;
    try {
      const res = await syncGsc(ws);
      syncJob = { jobId: res.jobId, status: res.queued ? "queued" : "already_queued" };
    } catch (err) {
      syncError = err;
    } finally {
      syncBusy = false;
    }
  }

  $effect(() =>
    live.subscribe(["job"], (e) => {
      if (!e || e.type !== "job" || e.queue !== GSC_SYNC_QUEUE || !syncJob || e.jobId !== syncJob.jobId) return;
      syncJob = { jobId: e.jobId, status: e.status, error: e.error };
    }),
  );
</script>

<section class="source" aria-labelledby="gsc-h">
  <div class="bar">
    <div class="mode">
      <h3 id="gsc-h">Search data</h3>
      <div class="toggle" data-testid="gsc-mode-toggle" data-mode={status.mode} aria-busy={modeBusy || undefined}>
        <Segmented options={MODES} value={mode} label="Search data source" testidPrefix="gsc-mode-toggle" onchange={switchMode} />
        {#if modeBusy}<span class="busy" role="status">Switching…</span>{/if}
      </div>
    </div>

    <ul class="health" aria-label="Search Console connection health">
      <li><i class="sq {connTone}" aria-hidden="true"></i>{connWords}</li>
      <li>{tokenWords}</li>
      <li>
        {#if status.lastSyncAt}<span title={dateTime(status.lastSyncAt)}>Last sync {relTime(status.lastSyncAt)}</span>{:else}Never synced{/if}
      </li>
    </ul>

    <div class="actions">
      <Button variant={connectIsYourMove ? "primary" : "secondary"} busy={connectBusy} onclick={connect} data-testid="gsc-connect">
        {status.connected ? "Reconnect GSC" : "Connect GSC"}
      </Button>
      <Button busy={syncBusy} disabled={!status.connected} onclick={sync} data-testid="gsc-sync">Sync now</Button>
    </div>
  </div>

  <div class="explain">
    {#if status.mode === "fixture_replay"}
      <p>
        <strong>Fixture replay is on.</strong> Priorities read <span class="num">{int(rows.fixture_replay)}</span> recorded Search
        Console rows{#if latest.fixture_replay}, latest week <span class="num">{shortDay(latest.fixture_replay)}</span>{/if}, replayed
        on this site's real URLs. The rows are synthetic, so decay and striking distance below are illustrative, not this site's
        live traffic.
      </p>
    {:else}
      <p>
        <strong>Live GSC OAuth is on.</strong> Priorities read
        {#if rows.live_oauth > 0}
          <span class="num">{int(rows.live_oauth)}</span> rows synced from your Search Console property{#if latest.live_oauth}, latest week
            <span class="num">{shortDay(latest.live_oauth)}</span>{/if}, kept current by a daily sync.
        {:else}
          rows synced from your Search Console property, and none have been synced yet.
        {/if}
      </p>
    {/if}
    {#if !status.connected}
      <p class="muted">
        {#if status.oauthConfigured}
          Sync needs a connected property: connect Search Console first.
        {:else}
          Connecting needs a Google OAuth client on the API server, and none is configured yet. Sync needs a connected property.
        {/if}
      </p>
    {/if}
  </div>

  {#if status.mode === "live_oauth" && !status.connected}
    <p class="note review" role="status">
      <i class="sq review" aria-hidden="true"></i>
      Live mode is on but Search Console isn't connected, so priorities have no search signal until you connect and sync.
    </p>
  {:else if status.mode === "live_oauth" && rows.live_oauth === 0}
    <p class="note review" role="status">
      <i class="sq review" aria-hidden="true"></i>Connected, but no live rows yet. Sync now to pull them.
    </p>
  {/if}
  {#if status.needsReconnect}
    <p class="note bad" role="alert">
      <i class="sq bad" aria-hidden="true"></i>Google rejected the stored credentials. Reconnect to resume syncing.
    </p>
  {/if}
  {#if modeError}<ErrorNotice error={modeError} />{/if}
  {#if connectError}<ErrorNotice error={connectError} />{/if}
  {#if syncError}<ErrorNotice error={syncError} />{/if}
  {#if syncJob}
    <p class="sync-state" role="status" data-testid="gsc-sync-state" data-status={syncJob.status}>
      {#if syncJob.status === "already_queued"}
        A sync is already queued for this workspace.
      {:else if syncJob.status === "queued"}
        Sync queued (job <span class="mono">{shortSha(syncJob.jobId, 8)}</span>). Status and priorities refresh when it finishes.
      {:else if syncJob.status === "completed"}
        Sync finished. Status and priorities are up to date.
      {:else}
        <span class="bad-text">Sync failed{#if syncJob.error}: {syncJob.error}{/if}</span>
      {/if}
    </p>
  {/if}

  <Disclosure title="Search Console connection details">
    <dl>
      <div>
        <dt>Property</dt>
        <dd>{status.propertyUrl ?? "None yet"}</dd>
      </div>
      <div>
        <dt>OAuth app</dt>
        <dd>{status.oauthConfigured ? "Configured on the API server" : "Not configured on the API server"}</dd>
      </div>
      <div>
        <dt>Access token</dt>
        <dd>{tokenWords}</dd>
      </div>
      <div>
        <dt>Last sync</dt>
        <dd>{status.lastSyncAt ? dateTime(status.lastSyncAt) : "Never"}</dd>
      </div>
      <div>
        <dt>Last error</dt>
        <dd>{#if status.lastError}<span class="bad-text">{status.lastError}</span>{:else}None{/if}</dd>
      </div>
      <div>
        <dt>Fixture rows</dt>
        <dd>
          <span class="num">{int(rows.fixture_replay)}</span>{#if latest.fixture_replay}, latest week
            <span class="num">{shortDay(latest.fixture_replay)}</span>{/if}
        </dd>
      </div>
      <div>
        <dt>Live rows</dt>
        <dd>
          {#if rows.live_oauth > 0}
            <span class="num">{int(rows.live_oauth)}</span>{#if latest.live_oauth}, latest week
              <span class="num">{shortDay(latest.live_oauth)}</span>{/if}
          {:else}
            None synced yet
          {/if}
        </dd>
      </div>
    </dl>
  </Disclosure>
</section>

<style>
  .source {
    display: grid;
    gap: var(--s-3);
    min-width: 0;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-3) var(--s-6);
  }
  .mode {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2) var(--s-3);
  }
  h3 {
    font-size: var(--t-ui);
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: var(--s-3);
  }
  .busy {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .health {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .health li {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
  }
  .health li:first-child {
    color: var(--ink);
    font-weight: 500;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    margin-left: auto;
  }
  .explain {
    display: grid;
    gap: var(--s-1);
    max-width: var(--measure);
  }
  .explain strong {
    font-weight: 600;
  }
  .muted {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .sq {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
  }
  .sq.ok {
    background: var(--ok-fill);
  }
  .sq.bad {
    background: var(--bad-fill);
  }
  .sq.idle {
    box-shadow: inset 0 0 0 2px var(--line-input);
  }
  .sq.review {
    box-shadow: inset 0 0 0 2px var(--review-ring);
  }
  .note {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    max-width: var(--measure);
  }
  .note .sq {
    transform: translateY(1px);
  }
  .note.bad {
    color: var(--bad);
  }
  .sync-state {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  dl {
    display: grid;
    margin: 0;
    max-width: 36rem;
  }
  dl > div {
    display: grid;
    grid-template-columns: 8rem minmax(0, 1fr);
    gap: var(--s-3);
    padding: var(--s-1) 0;
    border-bottom: 1px solid var(--line);
  }
  dl > div:last-child {
    border-bottom: 0;
  }
  dt {
    color: var(--text-2);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 599px) {
    .actions {
      margin-left: 0;
    }
  }
</style>
