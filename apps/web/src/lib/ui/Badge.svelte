<script lang="ts">
  import type { Snippet } from "svelte";

  type Tone = "ok" | "warn" | "bad" | "info" | "act" | "neutral";
  let { tone = "neutral", title, children }: { tone?: Tone; title?: string; children: Snippet } = $props();
</script>

<span class="badge {tone}" {title}>{@render children()}</span>

<style>
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid var(--hair-strong);
    background: var(--wash);
    color: var(--graphite);
    font-size: var(--t-xs);
    font-weight: 500;
    line-height: 18px;
    white-space: nowrap;
  }
  .ok {
    color: var(--ok);
    background: var(--ok-tint);
    border-color: var(--ok-line);
  }
  .warn {
    color: var(--warn);
    background: var(--warn-tint);
    border-color: var(--warn-line);
  }
  .bad {
    color: var(--bad);
    background: var(--bad-tint);
    border-color: var(--bad-line);
  }
  .act,
  .info {
    color: var(--act);
    background: var(--act-tint);
    border-color: var(--act-line);
  }
</style>
