<script lang="ts">
  import type { Snippet } from "svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { linkLabel } from "./brand-format";

  let {
    cite,
    citeLabel,
    mono = false,
    meta,
    children,
  }: { cite?: string | null; citeLabel?: string; mono?: boolean; meta?: Snippet; children: Snippet } = $props();
</script>

<figure class="q">
  <blockquote class:mono>{@render children()}</blockquote>
  {#if cite || meta}
    <figcaption class="small">
      {#if cite}<ExternalLink href={cite}>{citeLabel ?? linkLabel(cite)}</ExternalLink>{/if}
      {#if meta}<span class="meta">{@render meta()}</span>{/if}
    </figcaption>
  {/if}
</figure>

<style>
  .q {
    margin: 0;
    padding-left: var(--s-3);
    border-left: 2px solid var(--hair-strong);
    min-width: 0;
  }
  blockquote {
    margin: 0;
    color: var(--ink);
    line-height: var(--lh-prose);
    overflow-wrap: anywhere;
  }
  blockquote.mono {
    font-size: var(--t-sm);
    line-height: var(--lh-ui);
  }
  figcaption {
    margin-top: 2px;
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    align-items: baseline;
    color: var(--graphite);
  }
  .meta {
    display: inline-flex;
    gap: var(--s-2);
    align-items: baseline;
    flex-wrap: wrap;
  }
</style>
