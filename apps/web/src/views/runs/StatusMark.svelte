<script lang="ts">
  import type { Tone } from "./console";

  /** A state pixel: filled for ok / bad / signal / ink, hollow for review / idle. Decorative: the word beside it carries the state. */
  let { tone = "idle" }: { tone?: Tone } = $props();
</script>

<span class="mark {tone}" aria-hidden="true"></span>

<style>
  .mark {
    display: inline-block;
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
  }
  .ok {
    background: var(--ok-fill);
  }
  .bad {
    background: var(--bad-fill);
  }
  .signal {
    background: var(--signal);
  }
  .ink {
    background: var(--ink);
  }
  .review {
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .idle {
    box-shadow: inset 0 0 0 1.5px var(--text-3);
  }
</style>
