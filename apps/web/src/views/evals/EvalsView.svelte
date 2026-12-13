<script lang="ts">
  import { live } from "$lib/sse.svelte";
  import { router } from "$lib/router.svelte";
  import SectionNav from "$lib/ui/SectionNav.svelte";
  import PageHeader from "$lib/ui/PageHeader.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import CasesSection from "./CasesSection.svelte";
  import NegativeControlsSection from "./NegativeControlsSection.svelte";
  import ProofStrip from "./ProofStrip.svelte";
  import RoundsSection from "./RoundsSection.svelte";
  import RunEvalsSection from "./RunEvalsSection.svelte";
  import { EvalsData } from "./state.svelte";

  // The shell re-mounts views per workspace ({#key workspace.current.id}), so the id is fixed for this instance.
  const data = new EvalsData(workspace.current?.id ?? workspace.id ?? "");

  $effect(() => {
    void data.rounds.load();
  });
  $effect(() => {
    void data.roundClaims.load(); // follows the rounds payload
  });
  $effect(() => {
    void data.negativeControls.load();
  });
  $effect(() => {
    void data.golden.load();
  });
  $effect(() => {
    void data.cases.load();
  });
  $effect(() => {
    void data.suiteRuns.load();
  });
  $effect(() => {
    void data.latestRuns.load(); // follows the newest runs that hold case results
  });

  // A rejection writes a regression case; after a reconnect, catch up on everything workspace-scoped.
  $effect(() =>
    live.subscribe(["rule.proposed"], (event) => {
      void data.cases.load();
      if (event === undefined) {
        void data.suiteRuns.load();
        void data.negativeControls.load();
        void data.golden.load();
      }
    }),
  );

  const ready = $derived(!data.rounds.pending && !data.cases.pending);

  const section = $derived(router.query.case || router.query.section === "cases" ? "cases" :
    router.query.section === "benchmark" ? "benchmark" : "replay");
</script>

<div class="evals" data-testid={ready ? "view-evals" : undefined} aria-busy={!ready}>
  <PageHeader title="Evals" lede="Replay saved drafts against current rules or explore the separate reference benchmark." />
  <SectionNav label="Evaluation sections" active={section} links={[
    { id: "replay", label: "Replay drafts" },
    { id: "cases", label: "Regression cases" },
    { id: "benchmark", label: "Shared benchmark" },
  ]} />
  <ProofStrip {data} benchmark={section === "benchmark"} />
  <div hidden={section !== "replay"}><RunEvalsSection {data} /></div>
  {#if section === "benchmark"}
    <RoundsSection {data} />
    <NegativeControlsSection {data} />
  {:else if section === "cases"}
    <CasesSection {data} />
  {/if}
</div>

<style>
  .evals > :global(nav) { margin-top: var(--s-5); }
  .evals {
    /* Contains absolutely positioned descendants (visually-hidden text) inside main's scroller. */
    position: relative;
    /* Sections lay out against the view's own width (the sidebar and window size vary). */
    container: evals / inline-size;
    max-width: 1240px;
    padding: var(--s-7) var(--s-7) var(--s-8);
  }
  @media (max-width: 1279px) {
    .evals {
      padding: var(--s-6) var(--s-6) var(--s-8);
    }
  }
  @media (max-width: 899px) {
    .evals {
      padding: var(--s-5) var(--s-4) var(--s-7);
    }
  }
</style>
