<script lang="ts">
  import type { DeltaCell } from "./evals";

  let { cell }: { cell: DeltaCell | null } = $props();
</script>

{#if cell}
  <span class="num delta {cell.tone}"
    >{cell.text}{#if cell.verdict}<span class="visually-hidden"> ({cell.verdict})</span>{/if}</span
  >
{:else}
  <span class="faint">—</span>
{/if}

<style>
  .delta {
    color: var(--graphite);
    white-space: nowrap;
  }
  .ok {
    color: var(--ok);
    font-weight: 600;
  }
  .bad {
    color: var(--bad);
    font-weight: 600;
  }
  .warn {
    color: var(--warn);
    font-weight: 600;
  }
</style>
