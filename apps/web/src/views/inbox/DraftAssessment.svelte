<script lang="ts">
  import type { DraftInputs } from "@maintouch/shared";
  import DraftEvidence from "./DraftEvidence.svelte";

  let { inputs, reason }: { inputs: DraftInputs | null | undefined; reason: string | null } = $props();
</script>

<div class="assessment-body" data-testid="assessment-body">
  <DraftEvidence {inputs} />
  {#if reason}
    <div class="explanation">
      <h4>Draft explanation <span>· Unverified</span></h4>
      <p>{reason}</p>
    </div>
  {:else}
    <p>No explanation was recorded.</p>
  {/if}
</div>

<style>
  .assessment-body { display: grid; gap: var(--s-3); min-width: 0; overflow-wrap: anywhere; }
  h4 { font-size: var(--t-meta); line-height: var(--lh-meta); margin-bottom: var(--s-1); }
  span { font-weight: 400; color: var(--text-2); }
  p { white-space: pre-wrap; line-height: var(--lh-read); }
</style>
