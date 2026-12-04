<script lang="ts">
  import { untrack } from "svelte";
  import { relTime } from "$lib/format";
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import CooldownsLocks from "./CooldownsLocks.svelte";
  import CostLedger from "./CostLedger.svelte";
  import HealthAlerts from "./HealthAlerts.svelte";
  import HealthStrip from "./HealthStrip.svelte";
  import ManualTriggers from "./ManualTriggers.svelte";
  import PublicationsInspector from "./PublicationsInspector.svelte";
  import { CONSOLE_EVENTS, RunsConsole } from "./runs-console.svelte";
  import StepTimeline from "./StepTimeline.svelte";

  // App re-keys views on workspace change, so the id is fixed for this instance.
  const c = new RunsConsole(untrack(() => workspace.id ?? ""));

  $effect(() => untrack(() => c.loadStatic()));
  // Tracked loads: each re-runs when what its fetcher reads changes.
  $effect(() => {
    void c.costs.load();
  });
  $effect(() => {
    void c.steps.load();
  });
  $effect(() => {
    void c.publications.load();
  });
  $effect(() => live.subscribe(CONSOLE_EVENTS, c.onEvent));

  // The view root is "ready" once the first health read has settled either way.
  const ready = $derived(!c.health.pending || !c.apiHealth.pending);
  const loadingAny = $derived(c.health.loading || c.reliability.loading || c.runs.loading || c.apiHealth.loading);
</script>

<div class="console" data-testid={ready ? "view-runs" : undefined}>
  <header class="head">
    <div>
      <h1 class="display">Runs & reliability</h1>
      <p class="muted small">
        Workers, queues, run steps, spend and publications for this workspace.
        {#if c.health.data}Checked <time datetime={c.health.data.checkedAt}>{relTime(c.health.data.checkedAt)}</time>.{/if}
      </p>
    </div>
    <Button size="sm" onclick={c.reloadAll} busy={loadingAny}>Refresh all</Button>
  </header>

  <HealthStrip {c} />

  <div class="grid">
    <div class="col">
      <HealthAlerts {c} />
      <ManualTriggers {c} />
    </div>
    <div class="col">
      <StepTimeline {c} />
    </div>
  </div>

  <CooldownsLocks {c} />
  <CostLedger {c} />
  <PublicationsInspector {c} />
</div>

<style>
  .console {
    display: grid;
    gap: var(--s-5);
    padding: var(--s-6);
    max-width: 1480px;
  }
  .head {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--s-4);
  }
  .head p {
    margin-top: var(--s-1);
  }
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--s-5);
    align-items: start;
  }
  .col {
    display: grid;
    gap: var(--s-5);
    min-width: 0;
  }
  @media (max-width: 1100px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
