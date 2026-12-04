<script lang="ts">
  import type { InvariantRow } from "./logic";

  let { rows }: { rows: InvariantRow[] } = $props();
  const failed = $derived(rows.filter((r) => !r.passed).length);
</script>

<ul class="inv" aria-label="Invariants: {rows.length - failed} of {rows.length} pass">
  {#each rows as r (r.id)}
    <li class:fail={!r.passed} data-testid="invariant" data-invariant={r.id} data-passed={r.passed}>
      <span class="mark" aria-hidden="true">{r.passed ? "✓" : "✕"}</span>
      <span class="label">
        {r.label}<span class="visually-hidden">: {r.passed ? "passes" : "fails"}</span>
        {#if !r.passed}
          <span class="detail">{r.detail}{#if r.liveOnly}<span class="faint">{" (passed at drafting)"}</span>{/if}</span>
        {/if}
      </span>
    </li>
  {/each}
</ul>

<style>
  .inv {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-1) var(--s-4);
    font-size: var(--t-sm);
  }
  li {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    color: var(--graphite);
  }
  li.fail {
    grid-column: 1 / -1;
    color: var(--ink);
  }
  .mark {
    width: 1em;
    flex: none;
    font-weight: 600;
    color: var(--ok);
  }
  .fail .mark {
    color: var(--bad);
  }
  .label {
    min-width: 0;
  }
  .detail {
    display: block;
    color: var(--bad);
    font-size: var(--t-xs);
    overflow-wrap: anywhere;
  }
</style>
