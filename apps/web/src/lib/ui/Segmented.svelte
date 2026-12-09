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
    max-width: 100%;
    overflow-x: auto;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
    padding: 2px;
    gap: 2px;
    scrollbar-width: none;
  }
  button {
    flex-shrink: 0;
    border: 0;
    background: transparent;
    min-height: 26px;
    padding: 0 10px;
    border-radius: var(--r-1);
    font-size: var(--t-meta);
    font-weight: 500;
    color: var(--text-2);
    display: inline-flex;
    gap: 6px;
    align-items: center;
    transition: background-color var(--d-exit) var(--ease-out), color var(--d-exit) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    button:hover:not(.on) {
      color: var(--ink);
      background: var(--wash);
    }
  }
  button.on {
    background: var(--ink);
    color: var(--surface);
  }
  @media (pointer: coarse) {
    button {
      min-height: 40px;
    }
    .seg {
      padding: 2px;
    }
  }
  .count {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .on .count {
    color: var(--line-strong);
  }
</style>
