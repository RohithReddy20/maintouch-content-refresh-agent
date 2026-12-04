<script lang="ts" generics="V extends string">
  let {
    options,
    value = $bindable(),
    label,
    testidPrefix,
    onchange,
  }: {
    options: { value: V; label: string; count?: number | null }[];
    value: V;
    label: string;
    testidPrefix?: string;
    onchange?: (value: V) => void;
  } = $props();
</script>

<div class="seg" role="radiogroup" aria-label={label}>
  {#each options as opt (opt.value)}
    <button
      type="button"
      role="radio"
      aria-checked={value === opt.value}
      class:on={value === opt.value}
      data-testid={testidPrefix ? `${testidPrefix}-${opt.value}` : undefined}
      onclick={() => {
        value = opt.value;
        onchange?.(opt.value);
      }}
    >
      {opt.label}
      {#if opt.count !== undefined && opt.count !== null}<span class="num count">{opt.count}</span>{/if}
    </button>
  {/each}
</div>

<style>
  .seg {
    display: inline-flex;
    border: 1px solid var(--hair-strong);
    border-radius: var(--r-sm);
    background: var(--card);
    padding: 2px;
    gap: 2px;
  }
  button {
    border: 0;
    background: transparent;
    padding: 3px 10px;
    border-radius: 3px;
    font-size: var(--t-sm);
    color: var(--graphite);
    cursor: pointer;
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  button:hover {
    color: var(--ink);
    background: var(--wash);
  }
  button.on {
    background: var(--ink);
    color: var(--card);
  }
  .count {
    font-size: var(--t-xs);
    opacity: 0.8;
  }
</style>
