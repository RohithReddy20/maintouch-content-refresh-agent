<script lang="ts">
  import type { RunDetail } from "$lib/api";

  let { comparison }: { comparison: NonNullable<RunDetail["newSearchComparison"]> } = $props();
  const dates = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const values = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const scaled = $derived(Date.parse(comparison.recent.from) - Date.parse(comparison.prior.from) > 28 * 86400000);
  function range(period: typeof comparison.prior) {
    return dates.formatRange(new Date(period.from), new Date(period.through));
  }
</script>

<section data-testid="new-search-comparison">
  <table>
    <caption>New Search Console comparison</caption>
    <thead><tr><th scope="col"><span class="visually-hidden">Metric</span></th><th scope="col">Earlier</th><th scope="col">Recent</th></tr></thead>
    <tbody>
      <tr><th scope="row">Clicks</th><td>{values.format(comparison.prior.clicks)}</td><td>{values.format(comparison.recent.clicks)}</td></tr>
      <tr><th scope="row">Impressions</th><td>{values.format(comparison.prior.impressions)}</td><td>{values.format(comparison.recent.impressions)}</td></tr>
    </tbody>
  </table>
  <p>Earlier · {range(comparison.prior)}{scaled ? ", scaled to four weeks" : ""}</p>
  <p>Recent · {range(comparison.recent)}</p>
  <p class="note">No refresh started. Checking again uses model requests.</p>
</section>

<style>
  section {
    min-width: 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    padding: var(--s-3);
    border-left: 2px solid var(--signal-line);
    background: var(--signal-tint);
  }
  table { width: 100%; border-collapse: collapse; margin-bottom: var(--s-2); }
  caption { text-align: left; font-size: 14px; font-weight: 600; margin-bottom: var(--s-2); color: var(--ink); }
  td, th { padding: 4px 0; text-align: right; font-weight: 500; }
  thead tr { border-bottom: 1px solid var(--signal-line); }
  tbody th { text-align: left; }
  tbody td { font-size: 14px; font-variant-numeric: tabular-nums; color: var(--ink); overflow-wrap: anywhere; }
  .note { margin-top: var(--s-2); color: var(--ink); }
</style>
