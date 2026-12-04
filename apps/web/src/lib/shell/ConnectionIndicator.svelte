<script lang="ts">
  import { relTime } from "../format";
  import { live } from "../sse.svelte";

  const LABEL = { idle: "Not connected", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", offline: "Offline" } as const;
  const title = $derived(
    live.state === "live"
      ? `Live updates on. ${live.eventCount} events, last ${relTime(live.lastEventAt)}.`
      : live.state === "offline"
        ? "Live updates are off. The API stream is unreachable; retrying."
        : LABEL[live.state],
  );
</script>

<span class="conn {live.state}" data-testid="sse-status" data-state={live.state} {title} role="status">
  <span class="dot" aria-hidden="true"></span>{LABEL[live.state]}
</span>

<style>
  .conn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-sm);
    color: var(--graphite);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--faint);
  }
  .live .dot {
    background: var(--ok);
    box-shadow: 0 0 0 3px var(--ok-tint);
  }
  .live {
    color: var(--ok);
  }
  .connecting .dot,
  .reconnecting .dot {
    background: var(--warn);
    animation: pulse 1.2s ease-in-out infinite;
  }
  .offline .dot {
    background: var(--bad);
  }
  .offline {
    color: var(--bad);
  }
  @keyframes pulse {
    50% {
      opacity: 0.35;
    }
  }
</style>
