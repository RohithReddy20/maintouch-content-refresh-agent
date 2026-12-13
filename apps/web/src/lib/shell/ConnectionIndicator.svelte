<script lang="ts">
  import { relTime } from "../format";
  import { live } from "../sse.svelte";

  const LABEL = { idle: "Not connected", connecting: "Connecting…", live: "Connected", reconnecting: "Reconnecting…", offline: "Offline" } as const;
  const title = $derived(
    live.state === "live"
      ? `Live updates on. ${live.eventCount} events, last ${relTime(live.lastEventAt)}.`
      : live.state === "offline"
        ? "Live updates are off: the API stream is unreachable. Retrying; lists refetch when it's back."
        : LABEL[live.state],
  );
</script>

<!-- Static: colour plus a word. No ambient pulse (research-skills.md R23). -->
<span class="conn {live.state}" data-testid="sse-status" data-state={live.state} {title} role="status">
  <span class="dot" aria-hidden="true"></span><span class="label">{LABEL[live.state]}</span>
</span>

<style>
  .conn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-meta);
    font-weight: 500;
    color: var(--text-2);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    box-shadow: inset 0 0 0 1.5px var(--text-3);
  }
  .live .dot {
    box-shadow: none;
    background: var(--ok-fill);
  }
  .live {
    color: var(--ink);
  }
  .connecting .dot,
  .reconnecting .dot {
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .offline .dot {
    box-shadow: none;
    background: var(--bad-fill);
  }
  .offline {
    color: var(--bad);
  }
  @media (max-width: 360px) {
    .live .label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .live { gap: 0; }
  }
</style>
