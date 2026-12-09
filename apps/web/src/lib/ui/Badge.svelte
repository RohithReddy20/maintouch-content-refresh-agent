<script lang="ts">
  import type { Snippet } from "svelte";

  type Tone = "ok" | "warn" | "bad" | "info" | "act" | "neutral";
  let { tone = "neutral", title, children }: { tone?: Tone; title?: string; children: Snippet } = $props();
</script>

<span class="badge {tone}" {title}>{@render children()}</span>

<style>
  /* Square chips: a 1px line, a tint, sentence case. Colour only when it means something. */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 6px;
    border-radius: var(--r-1);
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--text-2);
    font-size: var(--t-meta);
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
    color: var(--review);
    background: var(--review-tint);
    border-color: var(--review-line);
  }
  .bad {
    color: var(--bad);
    background: var(--bad-tint);
    border-color: var(--bad-line);
  }
  /* Your move. */
  .act {
    color: var(--ink);
    background: var(--signal-tint);
    border-color: var(--signal-line);
  }
  .info {
    color: var(--ink);
    background: var(--wash);
    border-color: var(--line-strong);
  }
</style>
