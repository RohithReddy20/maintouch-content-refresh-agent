<script lang="ts">
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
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

  /** Jump to the run form and move focus there, so the next Tab lands on the first suite. No smooth scroll (R1). */
  function jumpToRun() {
    document.getElementById("run-evals")?.scrollIntoView({ block: "start" });
    document.getElementById("run-evals-title")?.focus({ preventScroll: true });
  }
</script>

<div class="evals" data-testid={ready ? "view-evals" : undefined} aria-busy={!ready}>
  <PageHeader
    title="Evals"
    lede="Where quality stands: how drafting rounds compare, whether the gate still catches bad edits, and which of your rejections now run as tests."
  >
    {#snippet actions()}
      <Button variant="secondary" onclick={jumpToRun}>Run evals</Button>
    {/snippet}
  </PageHeader>

  <ProofStrip {data} />
  <RoundsSection {data} />
  <NegativeControlsSection {data} />
  <CasesSection {data} />
  <RunEvalsSection {data} />
</div>

<style>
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
