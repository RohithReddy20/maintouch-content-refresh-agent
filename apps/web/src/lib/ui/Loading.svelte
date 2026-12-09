<script lang="ts">
  let { label = "Loading", lines = 3 }: { label?: string; lines?: number } = $props();
</script>

<!-- Static blocks plus a label; the only motion is the three-pixel stepper. -->
<div class="loading" role="status" aria-live="polite">
  <p class="label"><span class="steps" aria-hidden="true"><i></i><i></i><i></i></span>{label}</p>
  {#each Array.from({ length: lines }, (_, i) => i) as i (i)}
    <div class="bar" style:width="{92 - i * 17}%"></div>
  {/each}
</div>

<style>
  .loading {
    display: grid;
    gap: 10px;
    padding: var(--s-4) 0;
  }
  .label {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .steps {
    display: inline-flex;
    gap: 2px;
  }
  .steps i {
    width: 4px;
    height: 4px;
    background: var(--ink);
    opacity: 0.2;
    animation: step 900ms steps(1, end) infinite;
  }
  .steps i:nth-child(2) {
    animation-delay: 300ms;
  }
  .steps i:nth-child(3) {
    animation-delay: 600ms;
  }
  @media (prefers-reduced-motion: reduce) {
    .steps i {
      animation: none;
      opacity: 0.6;
    }
  }
  @keyframes step {
    0%,
    33% {
      opacity: 1;
    }
    34%,
    100% {
      opacity: 0.2;
    }
  }
  .bar {
    height: 10px;
    border-radius: var(--r-1);
    background: var(--wash-strong);
  }
</style>
