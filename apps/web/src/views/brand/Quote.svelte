<script lang="ts">
  import type { Snippet } from "svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { linkLabel } from "./brand-format";

  /**
   * Words quoted from somewhere (the site, a fact, a rule), with where they came from underneath.
   * `proposed` marks words the agent proposes and you haven't decided on yet: the only orange here (DESIGN_PLAN §2).
   */
  let {
    cite,
    citeLabel,
    code = false,
    proposed = false,
    size = "ui",
    meta,
    children,
  }: {
    cite?: string | null;
    citeLabel?: string;
    code?: boolean;
    proposed?: boolean;
    /** "read" sets the quote at 16/26 for sentences a reviewer has to read closely. */
    size?: "ui" | "read";
    meta?: Snippet;
    children: Snippet;
  } = $props();
</script>

<figure class="q" class:proposed>
  <blockquote class:code class:read={size === "read"}>{@render children()}</blockquote>
  {#if cite || meta}
    <figcaption>
      {#if cite}<ExternalLink href={cite}>{citeLabel ?? linkLabel(cite)}</ExternalLink>{/if}
      {#if meta}{@render meta()}{/if}
    </figcaption>
  {/if}
</figure>

<style>
  .q {
    margin: 0;
    padding-left: var(--s-3);
    border-left: 2px solid var(--line-strong);
    min-width: 0;
  }
  .q.proposed {
    border-left-color: var(--signal);
  }
  blockquote {
    margin: 0;
    color: var(--ink);
    max-width: var(--measure);
    overflow-wrap: anywhere;
  }
  blockquote.read {
    font-size: var(--t-read);
    line-height: var(--lh-read);
  }
  blockquote.code {
    font-family: var(--font-mono);
    font-size: var(--t-meta);
    line-height: var(--lh-ui);
  }
  figcaption {
    margin-top: var(--s-1);
    display: flex;
    flex-wrap: wrap;
    gap: 2px var(--s-3);
    align-items: baseline;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
