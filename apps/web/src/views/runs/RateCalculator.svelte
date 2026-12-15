<script lang="ts">
  import type { CostGroup, CostTotals } from "$lib/api";
  import { dateTime, int, plural, shortSha } from "$lib/format";
  import Button from "$lib/ui/Button.svelte";
  import { priceTokens, type Rates } from "./rates";

  let { totals, runs }: { totals: CostTotals; runs: CostGroup<"run">[] | null } = $props();
  const uid = $props.id();
  let open = $state(false);
  let selected = $state("");
  let rates = $state<Rates>({});
  const choices = $derived((runs ?? []).filter(run => run.key).sort((a, b) =>
    (b.meta.runCreatedAt ?? "").localeCompare(a.meta.runCreatedAt ?? "")));
  const usage = $derived(selected ? choices.find(r => r.key === selected) : totals);
  const estimate = $derived(usage ? priceTokens(usage, rates) : null);
</script>

<details bind:open data-testid="rate-calculator">
  <summary>Estimate API cost with your rates</summary>
  {#if open}
    <div class="calculator">
      <p>Enter rates in USD per million tokens. This comparison stays in this view. It makes no model requests and leaves the ledger unchanged.</p>
      <label class="scope">
        <span>Usage to price</span>
        <select bind:value={selected}>
          <option value="">All website activity</option>
          {#each choices as run (run.key)}
            <option value={run.key}>{run.meta.path} · {run.meta.runCreatedAt ? dateTime(run.meta.runCreatedAt) : "Date unavailable"} · {shortSha(run.key!)}</option>
          {/each}
          {#if selected && !usage}<option value={selected}>Selected run unavailable</option>{/if}
        </select>
      </label>
      {#if !runs}<p class="muted">Individual run totals are unavailable. Refresh the ledger to try again.</p>{/if}
      {#if usage && estimate}
        <p class="meta muted">{plural(usage.calls, "ledger entry", "ledger entries")} · {int(estimate.tokens)} tokens · {usage.models.join(", ")}</p>
        {#if usage.models.length > 1}
          <p class="warn">This combines multiple models. The same rates apply to all of them.</p>
        {/if}
        {#if usage.zeroTokenCalls}
          <p class="warn">{plural(usage.zeroTokenCalls, "entry has", "entries have")} no recorded tokens. The estimate may be incomplete.</p>
        {:else if usage.failedCalls}
          <p class="warn">Includes recorded tokens from failed attempts. Some usage may be missing.</p>
        {/if}
        {#if estimate.tokens > 0}
          <div class="rows">
            {#each estimate.lines as line (line.key)}
              {#if line.count}
                <div class="line">
                  <label for={uid + line.key}>{line.label}<span>{int(line.count)} tokens</span></label>
                  <input id={uid + line.key} type="text" inputmode="decimal" autocomplete="off" maxlength="24"
                    placeholder="USD / 1M" bind:value={rates[line.key]} aria-invalid={line.invalid}
                    aria-describedby={line.invalid ? uid + "-format" : undefined} />
                  <span class="amount num">{line.cost ?? "—"}</span>
                </div>
              {/if}
            {/each}
          </div>
          {#if estimate.lines.some(line => line.invalid)}
            <p id="{uid}-format" role="alert">Use zero or a positive number with up to nine decimal places. Use a period for decimals.</p>
          {/if}
          <div class="result">
            <output data-testid="rate-total">
              {#if estimate.total}Estimated API cost <strong>{estimate.total}</strong>
              {:else}Enter a rate for each row to see the total.{/if}
            </output>
            <Button size="sm" variant="ghost" onclick={() => rates = {}}>Clear rates</Button>
          </div>
          <p class="meta muted">Each row equals tokens × rate ÷ 1,000,000. Cache tokens are separate from uncached input. Counts may include estimates. Provider charges and subscription usage can differ.</p>
        {:else}
          <p>There are no recorded tokens to price.</p>
        {/if}
      {/if}
    </div>
  {/if}
</details>

<style>
  details { min-width: 0; border-block: 1px solid var(--line); overflow-wrap: anywhere; }
  summary { cursor: pointer; font-weight: 550; line-height: 1.4; padding: var(--s-3) 0; }
  .calculator { display: grid; grid-template-columns: minmax(0, 1fr); max-width: 46rem; gap: var(--s-3); padding-bottom: var(--s-4); }
  .scope { display: grid; gap: var(--s-1); }
  .scope span, label { font-weight: 550; }
  select, input { width: 100%; min-width: 0; }
  label span { display: block; color: var(--text-2); font-weight: 400; font-size: var(--t-meta); }
  .warn, [role="alert"] { color: var(--review); }
  .line { display: grid; align-items: center; grid-template-columns: 1fr minmax(6rem, 10rem) 1fr; gap: var(--s-2); border-bottom: 1px solid var(--line); padding: var(--s-2) 0; }
  .amount { text-align: right; }
  .result { display: flex; flex-wrap: wrap; gap: var(--s-2); align-items: center; justify-content: space-between; }
  output strong { font-size: var(--t-read); }
  @media (max-width: 640px) {
    .line { grid-template-columns: 1fr 1fr; }
    .amount { grid-column: 1 / -1; }
  }
</style>
