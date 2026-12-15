<script lang="ts">
  import { relTime } from "../format";
  import { live } from "../sse.svelte";

  let { compact }: { compact: boolean } = $props();
  const LABEL = {
    idle: "Updates off", connecting: "Starting updates…", live: "Live updates",
    reconnecting: "Retrying updates…", offline: "Updates offline",
  } as const;
  const title = $derived(
    live.state === "live"
      ? live.lastEventAt ? `Last workspace update ${relTime(live.lastEventAt)}.` : "Listening for changes to this workspace."
      : live.state === "offline"
        ? "Waiting for the workspace to reconnect. Lists will refresh automatically."
        : LABEL[live.state],
  );
</script>

<!-- Static: colour plus a word. No ambient pulse (research-skills.md R23). -->
<span class="conn {live.state}" class:compact data-testid="sse-status" data-state={live.state} {title} role="status">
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
    .compact.live .label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .compact.live { gap: 0; }
  }
</style>
