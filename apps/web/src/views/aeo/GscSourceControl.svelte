<script lang="ts">
  import { gscAuthorizeUrl, setGscMode, syncGsc } from "$lib/api";
  import { dateTime, int, relTime, shortSha } from "$lib/format";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import { shortDay } from "./priority";
  import type { GscMode, GscStatusData } from "./types";

  let { ws, status, onmodechanged }: { ws: string; status: GscStatusData; onmodechanged: () => void } = $props();

  const GSC_SYNC_QUEUE = "gsc-sync";
  const MODES: { value: GscMode; label: string }[] = [
    { value: "fixture_replay", label: "Fixture Replay" },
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
        title: `Search data source: ${labelOf(next)}`,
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
  <div class="mode">
    <header>
      <h2 id="gsc-h">Search Console data source</h2>
      <p class="small muted">Decides which clicks, impressions and positions the prioritizer reads.</p>
    </header>

    <div class="toggle" data-testid="gsc-mode-toggle" data-mode={status.mode} aria-busy={modeBusy || undefined}>
      <Segmented options={MODES} value={mode} label="Search Console data source" testidPrefix="gsc-mode-toggle" onchange={switchMode} />
      {#if modeBusy}<span class="small muted" role="status">Switching…</span>{/if}
    </div>
    {#if modeError}<ErrorNotice error={modeError} />{/if}

    <div class="modes">
      <div class="explain" class:active={status.mode === "fixture_replay"}>
        <h3>Fixture Replay {#if status.mode === "fixture_replay"}<Badge tone="warn">in use</Badge>{/if}</h3>
        <p class="small">
          Recorded, deterministic Search Console rows replayed on this site's real URLs. Reproducible for evals and demos, but not
          live traffic, so decay and striking-distance scores are synthetic.
        </p>
        <p class="xsmall muted">
          <span class="num">{int(rows.fixture_replay)}</span> rows{#if latest.fixture_replay}, latest week
            <span class="num">{shortDay(latest.fixture_replay)}</span>{/if}
        </p>
      </div>
      <div class="explain" class:active={status.mode === "live_oauth"}>
        <h3>Live GSC OAuth {#if status.mode === "live_oauth"}<Badge tone="ok">in use</Badge>{/if}</h3>
        <p class="small">
          Search Analytics pulled from your verified property over OAuth, kept current by a daily sync while this mode is on.
          Priorities then reflect real clicks and impressions.
        </p>
        <p class="xsmall muted">
          {#if rows.live_oauth > 0}
            <span class="num">{int(rows.live_oauth)}</span> rows{#if latest.live_oauth}, latest week
              <span class="num">{shortDay(latest.live_oauth)}</span>{/if}
          {:else}
            No live rows synced yet
          {/if}
        </p>
      </div>
    </div>

    {#if status.mode === "live_oauth" && !status.connected}
      <p class="note warn small" role="status">
        Live mode is on but Search Console isn't connected, so priorities have no search signal until you connect and sync.
      </p>
    {:else if status.mode === "live_oauth" && rows.live_oauth === 0}
      <p class="note warn small" role="status">Connected, but no live rows yet. Sync now to pull them.</p>
    {/if}
  </div>

  <div class="conn">
    <h3>Connection</h3>
    <dl>
      <div>
        <dt>Status</dt>
        <dd>
          {#if status.needsReconnect}
            <Badge tone="bad">Reconnect needed</Badge>
          {:else if status.connected}
            <Badge tone="ok">Connected</Badge>
          {:else}
            <Badge>Not connected</Badge>
          {/if}
        </dd>
      </div>
      <div>
        <dt>Property</dt>
        <dd>{#if status.propertyUrl}<code>{status.propertyUrl}</code>{:else}<span class="faint">None yet</span>{/if}</dd>
      </div>
      <div>
        <dt>OAuth app</dt>
        <dd>
          {#if status.oauthConfigured}Configured on the API{:else}<span class="muted">Not configured on the API server</span>{/if}
        </dd>
      </div>
      <div>
        <dt>Access token</dt>
        <dd>
          {#if status.tokenExpiresAt}
            <span class="num">{dateTime(status.tokenExpiresAt)}</span>
            {#if tokenPast}<span class="xsmall muted">expired, refreshed on the next sync</span>{/if}
          {:else}
            <span class="faint">None</span>
          {/if}
        </dd>
      </div>
      <div>
        <dt>Last sync</dt>
        <dd>
          {#if status.lastSyncAt}<span title={dateTime(status.lastSyncAt)}>{relTime(status.lastSyncAt)}</span>{:else}<span class="faint">Never</span>{/if}
        </dd>
      </div>
      <div>
        <dt>Last error</dt>
        <dd>{#if status.lastError}<span class="bad-text">{status.lastError}</span>{:else}<span class="faint">None</span>{/if}</dd>
      </div>
    </dl>

    {#if status.needsReconnect}
      <p class="note bad small" role="alert">Google rejected the stored credentials. Reconnect to resume syncing.</p>
    {/if}

    <div class="actions">
      <Button variant={status.connected && !status.needsReconnect ? "secondary" : "primary"} busy={connectBusy} onclick={connect} data-testid="gsc-connect">
        {status.connected ? "Reconnect GSC" : "Connect GSC"}
      </Button>
      <Button busy={syncBusy} disabled={!status.connected} onclick={sync} data-testid="gsc-sync">Sync now</Button>
    </div>
    {#if !status.connected}
      <p class="xsmall muted">Sync needs a connected property.</p>
    {/if}
    {#if connectError}<ErrorNotice error={connectError} />{/if}
    {#if syncError}<ErrorNotice error={syncError} />{/if}
    {#if syncJob}
      <p class="small sync-state" role="status" data-testid="gsc-sync-state" data-status={syncJob.status}>
        {#if syncJob.status === "already_queued"}
          A sync is already queued for this workspace.
        {:else if syncJob.status === "queued"}
          Sync queued (job <span class="num">{shortSha(syncJob.jobId, 8)}</span>). Status and priorities refresh when it finishes.
        {:else if syncJob.status === "completed"}
          Sync finished. Status and priorities are up to date.
        {:else}
          <span class="bad-text">Sync failed{#if syncJob.error}: {syncJob.error}{/if}</span>
        {/if}
      </p>
    {/if}
  </div>
</section>

<style>
  .source {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(260px, 2fr);
    gap: var(--s-6);
    padding: var(--s-5);
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-md);
  }
  @media (max-width: 900px) {
    .source {
      grid-template-columns: 1fr;
    }
  }
  .mode,
  .conn {
    display: grid;
    gap: var(--s-3);
    align-content: start;
    min-width: 0;
  }
  header {
    display: grid;
    gap: 2px;
  }
  h2 {
    font-size: var(--t-lg);
  }
  h3 {
    font-size: var(--t-sm);
    font-weight: 600;
    display: flex;
    gap: var(--s-2);
    align-items: center;
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: var(--s-3);
  }
  .modes {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--s-3);
  }
  @media (max-width: 640px) {
    .modes {
      grid-template-columns: 1fr;
    }
  }
  .explain {
    display: grid;
    gap: var(--s-1);
    align-content: start;
    padding: var(--s-3);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    color: var(--graphite);
  }
  .explain.active {
    border-color: var(--ink);
    color: var(--ink);
  }
  .note {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--hair-strong);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
  .note.warn {
    border-left-color: var(--warn);
    background: var(--warn-tint);
  }
  .note.bad {
    border-left-color: var(--bad);
    background: var(--bad-tint);
  }
  .conn {
    padding-left: var(--s-6);
    border-left: 1px solid var(--hair);
  }
  @media (max-width: 900px) {
    .conn {
      padding-left: 0;
      border-left: 0;
      padding-top: var(--s-4);
      border-top: 1px solid var(--hair);
    }
  }
  dl {
    display: grid;
    gap: 0;
    margin: 0;
  }
  dl > div {
    display: grid;
    grid-template-columns: 110px 1fr;
    gap: var(--s-2);
    padding: 5px 0;
    border-bottom: 1px solid var(--hair);
    font-size: var(--t-sm);
  }
  dl > div:last-child {
    border-bottom: 0;
  }
  dt {
    color: var(--graphite);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .bad-text {
    color: var(--bad);
  }
  .actions {
    display: flex;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
</style>
