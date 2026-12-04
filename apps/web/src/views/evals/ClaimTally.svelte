<script lang="ts">
  import type { ClaimCounts } from "$lib/api";

  /** Verified, needs review, ungrounded: green, amber, crimson (zeros fade out). */
  let { claims, pending = false }: { claims: ClaimCounts | null; pending?: boolean } = $props();
</script>

{#if claims}
  <span class="tally">
    <span class="visually-hidden">{claims.verified} verified, {claims.needs_review} need review, {claims.ungrounded} ungrounded</span>
    <span class="num v" class:zero={claims.verified === 0} aria-hidden="true">{claims.verified}</span>
    <span class="num nr" class:zero={claims.needs_review === 0} aria-hidden="true">{claims.needs_review}</span>
    <span class="num u" class:zero={claims.ungrounded === 0} aria-hidden="true">{claims.ungrounded}</span>
  </span>
{:else}
  <span class="faint">{pending ? "…" : "—"}</span>
{/if}

<style>
  .tally {
    display: inline-flex;
    gap: var(--s-2);
    white-space: nowrap;
  }
  .tally > .num {
    min-width: 2ch;
    text-align: right;
  }
  .v {
    color: var(--ok);
  }
  .nr {
    color: var(--warn);
  }
  .u {
    color: var(--bad);
    font-weight: 600;
  }
  .zero {
    color: var(--faint);
    font-weight: 400;
  }
</style>
