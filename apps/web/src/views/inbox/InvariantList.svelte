<script lang="ts">
  import type { InvariantRow } from "./logic";

  /** The six invariants for one edit, failures first. A filled pixel plus a word, never colour alone. */
  let { rows }: { rows: InvariantRow[] } = $props();
  const sorted = $derived([...rows].sort((a, b) => Number(a.passed) - Number(b.passed)));
  const failed = $derived(rows.filter((r) => !r.passed).length);
</script>

<ul class="inv" aria-label="Invariants: {rows.length - failed} of {rows.length} pass">
  {#each sorted as r (r.id)}
    <li class:fail={!r.passed} data-testid="invariant" data-invariant={r.id} data-passed={r.passed}>
      <span class="px" aria-hidden="true"></span>
      <span class="label">
        {r.label}<span class="state">{r.passed ? "" : ": fails"}</span>
        {#if !r.passed}
          <span class="detail">{r.detail}{#if r.liveOnly}{" "}It passed when the run was drafted.{/if}</span>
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
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
    gap: var(--s-1) var(--s-4);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  li {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    color: var(--text-2);
  }
  li.fail {
    grid-column: 1 / -1;
    color: var(--ink);
  }
  .px {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    background: var(--ok-fill);
    transform: translateY(-1px);
  }
  .fail .px {
    background: var(--bad-fill);
  }
  .state {
    color: var(--bad);
    font-weight: 500;
  }
  .label {
    min-width: 0;
  }
  .detail {
    display: block;
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
</style>
