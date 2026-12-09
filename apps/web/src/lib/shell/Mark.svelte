<script lang="ts">
  const PIXELS = [1, 1, 0, 1, 2, 1, 0, 1, 1] as const;
</script>

<!-- The desk's mark: a 3×3 pixel block, one pixel lit orange (the item awaiting you). Decorative. -->
<span class="mark" aria-hidden="true">
  {#each PIXELS as p, i (i)}<i class:on={p === 1} class:sig={p === 2}></i>{/each}
</span>

<style>
  .mark {
    display: inline-grid;
    grid-template-columns: repeat(3, 5px);
    gap: 1px;
    flex-shrink: 0;
  }
  i {
    width: 5px;
    height: 5px;
    border-radius: var(--r-px);
    background: var(--line-strong);
  }
  .on {
    background: var(--ink);
  }
  .sig {
    background: var(--signal);
  }
</style>
