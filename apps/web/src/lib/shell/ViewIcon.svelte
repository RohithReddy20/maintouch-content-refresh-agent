<script lang="ts">
  import type { ViewName } from "../router.svelte";
  let { view }: { view: ViewName } = $props();
  // 16px line icons, drawn on a 16 grid with square caps to match the near-square brand.
  const ICON: Record<ViewName, string> = {
    inbox: "M2 9h3.5l1 2h3l1-2H14M2 9l2-6h8l2 6v4H2z",
    aeo: "M2 2h3v3H2zM6.5 2h3v3h-3zM11 2h3v3h-3zM2 6.5h3v3H2zM11 6.5h3v3h-3zM2 11h3v3H2zM6.5 11h3v3h-3z",
    brand: "M3 2h10v12l-5-3-5 3z",
    runs: "M1.5 8.5h3l2-5 3 9 2-4h3",
    evals: "M2 2h12v12H2zM5 8l2 2 4-4.5",
  };
</script>
<svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
  <path d={ICON[view]} fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round" />
</svg>
