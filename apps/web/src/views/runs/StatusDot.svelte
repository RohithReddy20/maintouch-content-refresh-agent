<script lang="ts">
  import type { Tone } from "./console";

  let { tone = "neutral", hollow = false }: { tone?: Tone; hollow?: boolean } = $props();
</script>

<span class="dot {tone}" class:hollow aria-hidden="true"></span>

<style>
  .dot {
    display: inline-block;
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--faint);
    border: 1.5px solid var(--faint);
  }
  .ok {
    background: var(--ok);
    border-color: var(--ok);
  }
  .warn {
    background: var(--warn);
    border-color: var(--warn);
  }
  .bad {
    background: var(--bad);
    border-color: var(--bad);
  }
  .info {
    background: var(--act);
    border-color: var(--act);
  }
  .hollow {
    background: var(--card);
  }
</style>
