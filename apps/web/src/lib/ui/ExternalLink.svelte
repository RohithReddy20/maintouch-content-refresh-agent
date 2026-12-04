<script lang="ts">
  import type { Snippet } from "svelte";

  let { href, title, children }: { href: string; title?: string; children?: Snippet } = $props();
</script>

<a {href} {title} target="_blank" rel="noopener noreferrer" class="ext">
  {#if children}{@render children()}{:else}{href}{/if}<span class="visually-hidden"> (opens in a new tab)</span>
</a>

<style>
  .ext {
    overflow-wrap: anywhere;
  }
</style>
