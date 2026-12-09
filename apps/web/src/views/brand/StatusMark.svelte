<script lang="ts">
  import type { Snippet } from "svelte";
  import type { PixelTone } from "$lib/ui/PixelStrip.svelte";

  /**
   * One pixel plus the word that says what it means (DESIGN_PLAN §6, R4): filled for verified, wrong or awaiting you,
   * hollow for needs-a-look and nothing-yet, so the state never rides on colour alone.
   */
  let { tone, children }: { tone: PixelTone; children: Snippet } = $props();
</script>

<span class="mark {tone}"><i aria-hidden="true"></i>{@render children()}</span>

<style>
  .mark {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--ink);
    white-space: nowrap;
  }
  i {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    align-self: center;
  }
  .ok i {
    background: var(--ok-fill);
  }
  .bad i {
    background: var(--bad-fill);
  }
  .signal i {
    background: var(--signal);
  }
  .review i {
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .idle i {
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .ok {
    color: var(--ok);
  }
  .bad {
    color: var(--bad);
  }
  .review {
    color: var(--review);
  }
  .idle {
    color: var(--text-2);
  }
</style>
