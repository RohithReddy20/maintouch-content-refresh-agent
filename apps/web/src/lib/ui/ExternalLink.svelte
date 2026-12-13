<script lang="ts">
  import type { Snippet } from "svelte";
  import { externalHttpUrl } from "../format";

  let { href, base, title, children }: { href: string; base?: string; title?: string; children?: Snippet } = $props();
  const destination = $derived(externalHttpUrl(href, base));
</script>

{#snippet label()}{#if children}{@render children()}{:else}{href}{/if}{/snippet}
{#if destination}
  <a href={destination} {title} target="_blank" rel="noopener noreferrer" class="ext">
    {@render label()}<span class="visually-hidden"> (opens in a new tab)</span>
  </a>
{:else}
  <span class="ext">{@render label()}</span>
{/if}

<style>
  .ext {
    overflow-wrap: anywhere;
  }
</style>
