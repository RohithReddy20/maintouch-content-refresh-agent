<script lang="ts">
  import type { DraftInputs } from "@maintouch/shared";
  import DraftAssessment from "./DraftAssessment.svelte";
  import { explanationWarning } from "./evidence-warnings";

  // Only apply the check to actual saved inputs. The paired pilot reconstructs
  // its counts and deliberately renders DraftAssessment directly.
  let { inputs, reason }: { inputs: DraftInputs | null | undefined; reason: string | null } = $props();
  const warning = $derived(explanationWarning(reason, inputs));
</script>

{#if warning}
  <p class="warning" data-testid="explanation-warning"><strong>Check the explanation.</strong> {warning}</p>
{/if}
<DraftAssessment {inputs} {reason} />

<style>
  .warning {
    border-left: 2px solid var(--review); background: var(--review-tint); padding: var(--s-3);
    line-height: 1.5; color: var(--ink); font-size: var(--t-ui);
  }
</style>
