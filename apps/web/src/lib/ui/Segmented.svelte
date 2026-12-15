<script lang="ts" generics="V extends string">
  let {
    options,
    value = $bindable(),
    label,
    testidPrefix,
    onchange,
    controlled = false,
  }: {
    options: { value: V; label: string; count?: number | null }[];
    value: V;
    label: string;
    testidPrefix?: string;
    onchange?: (value: V) => void;
    /** The owner may decline a selection, for example if a draft would be lost. */
    controlled?: boolean;
  } = $props();

  let group: HTMLDivElement;
  const selected = $derived(Math.max(0, options.findIndex((option) => option.value === value)));

  function select(next: V) {
    if (next === value) return;
    if (!controlled) value = next;
    onchange?.(next);
  }

  function move(event: KeyboardEvent, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft": case "ArrowUp": next = (index + options.length - 1) % options.length; break;
      case "ArrowRight": case "ArrowDown": next = (index + 1) % options.length; break;
      case "Home": next = 0; break;
      case "End": next = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    group.querySelectorAll("button")[next]?.focus();
    const option = options[next];
    if (option) select(option.value);
  }
</script>

<div bind:this={group} class="seg" role="radiogroup" aria-label={label}>
  {#each options as opt, index (opt.value)}
    <button
      type="button"
      role="radio"
      aria-checked={value === opt.value}
      tabindex={index === selected ? 0 : -1}
      class:on={value === opt.value}
      data-testid={testidPrefix ? `${testidPrefix}-${opt.value}` : undefined}
      onclick={() => select(opt.value)}
      onkeydown={(event) => move(event, index)}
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
      min-height: 44px;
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
