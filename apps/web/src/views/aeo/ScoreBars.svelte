<script lang="ts">
  import { scoreParts } from "./priority";
  import type { Breakdown } from "./types";

  let { breakdown }: { breakdown: Breakdown } = $props();
  const parts = $derived(scoreParts(breakdown));
</script>

<p class="note">Each signal is scored out of 1; the priority weights the four.</p>
<ul class="bars" aria-label="Score signals, each out of 1">
  {#each parts as p (p.key)}
    <li title={p.hint}>
      <span class="label">{p.label}</span>
      <span class="track" aria-hidden="true"><span class="fill" style:width="{p.value * 100}%"></span></span>
      <span class="value"><span class="num">{p.value.toFixed(2)}</span> of 1</span>
    </li>
  {/each}
</ul>

<style>
  .note {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    margin-bottom: var(--s-2);
  }
  .bars {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-1);
  }
  li {
    display: grid;
    grid-template-columns: 7.5rem minmax(3rem, 1fr) auto;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .label {
    white-space: nowrap;
  }
  .track {
    height: 3px;
    background: var(--wash-strong);
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--ink);
  }
  .value {
    text-align: right;
    white-space: nowrap;
  }
  .value .num {
    color: var(--ink);
  }
</style>
