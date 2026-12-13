<script lang="ts">
  import { disconnectGsc, gscAuthorizeUrl, setGscMode, syncGsc, updateSettings } from "$lib/api";
  import { dateTime, int, relTime, shortSha } from "$lib/format";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { workspace } from "$lib/workspace.svelte";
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
    { value: "fixture_replay", label: "Sample data" },
    { value: "live_oauth", label: "Live Search Console" },
  ];
  const labelOf = (m: GscMode) => MODES.find((o) => o.value === m)?.label ?? m;

  // Follows the API; overridden while a switch is in flight and reset if it fails.
  let mode = $derived(status.mode);
  let modeBusy = $state(false);
  let modeError = $state<unknown>(null);
  let connectBusy = $state(false);
  let connectError = $state<unknown>(null);
  let disconnectOpen = $state(false);
  let clearing = $state(false);
  let disconnectError = $state<unknown>(null);
  let target = $state<{ ws: string; version: number; name: string; property: string | null }>();
  const changed = $derived(!status.connected || target?.ws !== ws || target.version !== status.connectionVersion || target.property !== status.propertyUrl);
  const wasDisconnected = $derived(!status.connected && status.connectionVersion > 0);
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
            ? status.connected && status.currentBatch ? "Priorities now read the latest Search Console sync." : "Connect and sync before using live traffic."
            : "Priorities now use sample search data.",
      });
      onmodechanged();
    } catch (err) {
      modeError = err;
      mode = status.mode;
    } finally {
      modeBusy = false;
    }
  }

  function confirmDisconnect() {
    target = { ws, version: status.connectionVersion, name: workspace.current?.siteUrl ?? "This website", property: status.propertyUrl };
    disconnectError = null;
    disconnectOpen = true;
  }

  async function disconnect() {
    if (clearing || changed || !target) return;
    clearing = true;
    disconnectError = null;
    try {
      const result = await disconnectGsc(target.ws, target.version);
      syncJob = null;
      syncError = null;
      disconnectOpen = false;
      toast.push({ tone: "info", title: "Search Console disconnected",
        body: result.schedulePending ? "Local access removed. The worker will update its schedule when it restarts." : target.name });
      onmodechanged();
    } catch (err) {
      disconnectError = err;
      onmodechanged();
    } finally {
      clearing = false;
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

  let scheduleBusy = $state(false);
  async function toggleSchedule() {
    if (scheduleBusy) return;
    scheduleBusy = true;
    syncError = null;
    const enable = status.autoSync === false;
    try {
      await updateSettings(ws, { gscAutoSync: enable });
      toast.push({ tone: "ok", title: enable ? "Daily search sync enabled" : "Daily search sync paused" });
      onmodechanged();
    } catch (err) {
      syncError = err;
    } finally {
      scheduleBusy = false;
    }
  }

  async function sync() {
    if (status.queueAvailable === false) return;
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
        {#if status.lastSyncAt}<span title={dateTime(status.lastSyncAt)}>Last sync {relTime(status.lastSyncAt)}</span>{:else if wasDisconnected}Sync stopped{:else}Never synced{/if}
      </li>
    </ul>

    <div class="actions">
      <Button variant={connectIsYourMove ? "primary" : "secondary"} busy={connectBusy} onclick={connect} data-testid="gsc-connect">
        {status.connected ? "Reconnect GSC" : "Connect GSC"}
      </Button>
      <Button busy={syncBusy} disabled={!status.connected || !status.propertyUrl || status.queueAvailable === false || clearing} onclick={sync} data-testid="gsc-sync">Sync now</Button>
      {#if status.connected}
        <Button variant="ghost" disabled={modeBusy || connectBusy || clearing} aria-haspopup="dialog"
          onclick={confirmDisconnect} data-testid="gsc-disconnect">Disconnect</Button>
      {/if}
    </div>
  </div>

  {#if status.connected && status.queueAvailable === false}
    <div class="daily" role="status">
      <span>Start the workflow engine to sync search data.</span>
      <Button size="sm" onclick={onmodechanged}>Check again</Button>
    </div>
  {:else if status.connected && !status.propertyUrl}
    <p role="status">Reconnect to choose a verified property before syncing.</p>
  {/if}
  {#if status.connected && status.propertyUrl && status.mode === "live_oauth"}
    <div class="daily">
      <span>Daily sync is {status.autoSync === false ? "off" : "on"}. Manual sync is still available.</span>
      <Button size="sm" busy={scheduleBusy} onclick={toggleSchedule} data-testid="gsc-schedule">
        {status.autoSync === false ? "Enable daily sync" : "Pause daily sync"}
      </Button>
    </div>
  {/if}

  <div class="explain">
    {#if status.mode === "fixture_replay" && rows.fixture_replay === 0}
      <p><strong>No sample search data for this website.</strong> Connect Google Search Console and select the live source to include your site's search traffic in the rankings.</p>
    {:else if status.mode === "fixture_replay"}
      <p>
        <strong>Sample data is on.</strong> Priorities read <span class="num">{int(rows.fixture_replay)}</span> recorded Search
        Console rows{#if latest.fixture_replay}, latest week <span class="num">{shortDay(latest.fixture_replay)}</span>{/if}, replayed
        on this site's real URLs. The sample rows illustrate traffic changes. Connect Search Console to see real traffic.
      </p>
    {:else if status.connected && status.lastSyncAt && status.currentBatch === false}
      <p><strong>Sync needed.</strong> Rankings and drafts exclude search data until a complete sync succeeds. Sync at least once every seven days.</p>
    {:else if status.connected && rows.live_oauth > 0}
      <p>
        <strong>Live Search Console is on.</strong> Priorities use <span class="num">{int(rows.live_oauth)}</span> rows from your property{#if latest.live_oauth}, latest week
          <span class="num">{shortDay(latest.live_oauth)}</span>{/if}.
      </p>
    {/if}
    {#if wasDisconnected}
      <p class="muted" data-testid="gsc-disconnected">Disconnected on this website. Live traffic is excluded from new rankings and drafts.
        {#if status.retainedLiveRows}{int(status.retainedLiveRows)} historical {status.retainedLiveRows === 1 ? "row remains" : "rows remain"} stored locally.{/if}
      </p>
    {:else if !status.connected}
      <p class="muted">
        {#if status.oauthConfigured}
          Sync needs a connected property: connect Search Console first.
        {:else}
          Connecting needs a Google OAuth client on the API server, and none is configured yet. Sync needs a connected property.
        {/if}
      </p>
    {/if}
  </div>

  {#if status.mode === "live_oauth" && !status.connected && !wasDisconnected}
    <p class="note review" role="status">
      <i class="sq review" aria-hidden="true"></i>
      Live mode is on but Search Console isn't connected, so priorities have no search signal until you connect and sync.
    </p>
  {:else if status.mode === "live_oauth" && status.connected && rows.live_oauth === 0 && (!status.lastSyncAt || status.currentBatch !== false)}
    <p class="note review" role="status">
      <i class="sq review" aria-hidden="true"></i>{status.lastSyncAt ? "The last sync found no matching rows. Check the selected property and imported URLs." : "Connected, but no live rows yet. Sync now to pull them."}
    </p>
  {/if}
  {#if status.needsReconnect}
    <p class="note bad" role="alert">
      <i class="sq bad" aria-hidden="true"></i>Google rejected the stored credentials. Reconnect to resume syncing.
    </p>
  {/if}
  {#if modeError}<ErrorNotice error={modeError} />{/if}
  {#if connectError}<ErrorNotice error={connectError} />{/if}
  {#if status.connected && syncError}<ErrorNotice error={syncError} />{/if}
  {#if status.connected && syncJob}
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

{#if disconnectOpen && target}
  <Modal bind:open={disconnectOpen} title="Disconnect Search Console?" width="540px" testid="gsc-confirm">
    <div class="disconnect">
      <p><strong>{target.name}</strong>{#if target.property}<br />{target.property}{/if}</p>
      <p>This removes the saved Google credentials for this website and stops future syncs. New rankings and drafts will exclude its live search data.</p>
      <p>Past search rows and reviews stay on this computer. Other websites keep their connections.</p>
      <p>Google account permissions stay in place. You can revoke access separately in your Google account.</p>
      {#if changed}
        <p class="warn-text" role="alert">The connection changed. Cancel and check the latest account before disconnecting.</p>
      {:else if disconnectError}
        <ErrorNotice error={disconnectError} />
      {/if}
    </div>
    {#snippet footer()}
      <Button variant="ghost" disabled={clearing} onclick={() => (disconnectOpen = false)}>Cancel</Button>
      <Button variant="danger" disabled={changed} busy={clearing} onclick={disconnect} data-testid="gsc-disconnect-confirm">Disconnect</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .disconnect { display: grid; gap: var(--s-3); line-height: var(--lh-read); overflow-wrap: anywhere; }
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
  .daily { display: flex; align-items: center; gap: var(--s-3); flex-wrap: wrap; }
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
