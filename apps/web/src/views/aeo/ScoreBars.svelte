<script lang="ts">
  import { scoreParts } from "./priority";
  import type { Breakdown } from "./types";

  let { breakdown }: { breakdown: Breakdown } = $props();
  const parts = $derived(scoreParts(breakdown));
</script>

<ul class="bars" aria-label="Score components, each 0 to 1">
  {#each parts as p (p.key)}
    <li title={p.hint}>
      <span class="label">{p.label}</span>
      <span class="track" aria-hidden="true"><span class="fill" style:width="{p.value * 100}%"></span></span>
      <span class="num value">{p.value.toFixed(2)}</span>
    </li>
  {/each}
</ul>

<style>
  .bars {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
    min-width: 200px;
  }
  li {
    display: grid;
    grid-template-columns: 104px 1fr 34px;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .label {
    white-space: nowrap;
  }
  .track {
    height: 5px;
    background: var(--wash-strong);
    border-radius: 2px;
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--graphite);
  }
  .value {
    text-align: right;
    color: var(--ink);
  }
</style>
