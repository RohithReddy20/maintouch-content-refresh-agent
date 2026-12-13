<script lang="ts">
  import { untrack } from "svelte";
  import { errorMessage } from "$lib/api";
  import { relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import SectionNav from "$lib/ui/SectionNav.svelte";
  import PageHeader from "$lib/ui/PageHeader.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import { healthSentence } from "./console";
  import CooldownsLocks from "./CooldownsLocks.svelte";
  import CostLedger from "./CostLedger.svelte";
  import HealthAlerts from "./HealthAlerts.svelte";
  import ManualTriggers from "./ManualTriggers.svelte";
  import PublicationsInspector from "./PublicationsInspector.svelte";
  import { CONSOLE_EVENTS, RunsConsole } from "./runs-console.svelte";
  import StepTimeline from "./StepTimeline.svelte";
  import SystemStatus from "./SystemStatus.svelte";

  // App re-keys views on workspace change, so the id is fixed for this instance.
  const links = [
    { id: "health", label: "Health" },
    { id: "timeline", label: "Timeline" },
    { id: "costs", label: "Costs" },
    { id: "publications", label: "Publications" },
    { id: "manual", label: "Manual runs" },
  ];
  const section = $derived(router.query.action ? "manual" : router.query.run ? "timeline" :
    links.find((entry) => entry.id === router.query.section)?.id ?? "health");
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

  // Jump to the requested action only after the data above it has settled and the form has a stable position.
  let focusedAction = $state<string | null>(null);
  $effect(() => {
    const action = router.query.action;
    if (!action) { focusedAction = null; return; }
    if (!["refresh", "crawl"].includes(action) || action === focusedAction || c.health.pending || c.runs.pending) return;
    const target = document.getElementById(`runs-${action}-trigger`);
    if (target) {
      target.scrollIntoView({ block: "start" });
      target.focus({ preventScroll: true });
      focusedAction = action;
    }
  });

  /** The lede answers "is anything broken right now?" in one sentence (DESIGN_PLAN §1). */
  const lede = $derived.by(() => {
    const h = c.health.data;
    const api = c.apiHealth.data;
    if (!h) {
      if (c.health.error) return `Health checks didn't load: ${errorMessage(c.health.error)}. Refresh all to try again.`;
      return "Checking the worker, queues and recent runs…";
    }
    return healthSentence({
      worker: api?.worker ?? null,
      dbOk: api ? api.db.ok : c.apiHealth.error ? false : null,
      crawl: h.crawl,
      alerts: h.alerts,
    });
  });
</script>

<div class="view" data-testid={ready ? "view-runs" : undefined}>
  <PageHeader title="Runs & reliability" {lede}>
    {#snippet meta()}
      {#if c.health.data}
        Health checked <time datetime={c.health.data.checkedAt}>{relTime(c.health.data.checkedAt)}</time>{live.state === "live" ? ", updating live." : "."}
      {/if}
    {/snippet}
    {#snippet actions()}
      <Button onclick={c.reloadAll} busy={loadingAny}>Refresh all</Button>
    {/snippet}
  </PageHeader>

  <SectionNav label="Run sections" active={section} {links} />

  <div hidden={section !== "health"} class="pair status-row">
    <HealthAlerts {c} />
    <SystemStatus {c} />
  </div>

  {#if section === "timeline"}
    <StepTimeline {c} />
  {:else if section === "costs"}
    <CostLedger {c} />
  {:else if section === "publications"}
    <PublicationsInspector {c} />
  {/if}

  <div hidden={section !== "manual"} class="pair">
    <ManualTriggers {c} />
    <CooldownsLocks {c} />
  </div>
</div>

<style>
  .view {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-5);
    padding: var(--s-7);
    max-width: 1360px;
  }
  /* Two columns only on wide desktop, where each side still reads at a comfortable measure. */
  .pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--s-8) var(--s-7);
    align-items: start;
  }
  .status-row {
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  }
  @media (max-width: 1279px) {
    .view {
      padding: var(--s-6);
    }
  }
  @media (max-width: 1100px) {
    .pair,
    .status-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 899px) {
    .view {
      padding: var(--s-4);
      gap: var(--s-4);
    }
  }

  /* ---- Shared section anatomy for this view's panels (scoped to the view root). ---- */
  .view :global(.r-section) {
    display: grid;
    gap: var(--s-3);
    align-content: start;
    min-width: 0;
  }
  .view :global(.r-head) {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--s-2) var(--s-4);
  }
  .view :global(.r-head h2) {
    font-size: var(--t-read);
    line-height: var(--lh-ui);
  }
  .view :global(.r-head .r-tools) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2);
  }
  .view :global(.r-sub) {
    flex: 1 0 100%;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .view :global(.r-surface) {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    min-width: 0;
  }
  .view :global(.r-state) {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
    font-weight: 500;
    white-space: nowrap;
  }
  .view :global(.r-err) {
    color: var(--bad);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .view :global(.r-note) {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  /* A text button that reads like a link: ink, underlined, never orange. */
  .view :global(.linkish) {
    display: inline-flex;
    align-items: center;
    gap: 0.3em; /* flex drops the space between "Open run" and its id */
    min-height: 24px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--ink);
    font: inherit;
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
    transition: text-decoration-color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .view :global(.linkish:hover) {
      text-decoration-color: var(--ink);
    }
  }
  @media (pointer: coarse) {
    .view :global(.linkish) {
      min-height: 44px;
    }
  }
  .view :global(table.data td.r .num),
  .view :global(table.data th.r) {
    white-space: nowrap;
  }

  /* Below 600px a wide table becomes label/value stacks: one block per row, each cell labelled by data-label. */
  @media (max-width: 599px) {
    .view :global(table.stack thead) {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
    .view :global(table.stack),
    .view :global(table.stack tbody),
    .view :global(table.stack tfoot),
    .view :global(table.stack tr) {
      display: block;
      width: 100%;
    }
    .view :global(table.stack tr) {
      padding: var(--s-3) var(--s-4);
      border-bottom: 1px solid var(--line);
    }
    .view :global(table.stack tr:last-child) {
      border-bottom: 0;
    }
    .view :global(table.stack td),
    .view :global(table.stack tfoot th) {
      display: grid;
      grid-template-columns: 8.5rem minmax(0, 1fr);
      gap: var(--s-3);
      padding: 2px 0;
      border: 0;
      text-align: left;
    }
    .view :global(table.stack td::before) {
      content: attr(data-label);
      color: var(--text-2);
      font-size: var(--t-meta);
      font-weight: 400;
    }
    .view :global(table.stack td.lead) {
      display: block;
      padding-bottom: var(--s-1);
    }
    .view :global(table.stack td.lead::before) {
      content: none;
    }
    .view :global(table.stack tbody tr:hover td) {
      background: none;
    }
  }
</style>
