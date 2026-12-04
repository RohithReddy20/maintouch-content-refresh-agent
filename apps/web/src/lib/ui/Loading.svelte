<script lang="ts">
  let { label = "Loading", lines = 3 }: { label?: string; lines?: number } = $props();
</script>

<div class="loading" role="status" aria-live="polite">
  <span class="visually-hidden">{label}</span>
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
  .bar {
    height: 10px;
    border-radius: 3px;
    background: linear-gradient(90deg, var(--wash) 0%, var(--wash-strong) 50%, var(--wash) 100%);
    background-size: 200% 100%;
    animation: shimmer 1.4s ease-in-out infinite;
  }
  @keyframes shimmer {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: -100% 0;
    }
  }
</style>
