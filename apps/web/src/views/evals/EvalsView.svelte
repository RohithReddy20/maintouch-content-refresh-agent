<script lang="ts">
  import { live } from "$lib/sse.svelte";
  import Button from "$lib/ui/Button.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import CasesSection from "./CasesSection.svelte";
  import Glance from "./Glance.svelte";
  import NegativeControlsSection from "./NegativeControlsSection.svelte";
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

  function jumpToRun() {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("run-evals")?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }
</script>

<div class="evals" data-testid={ready ? "view-evals" : undefined} aria-busy={!ready}>
  <header class="head">
    <div>
      <h1 class="display">Evals</h1>
      <p class="lede muted">
        Where quality stands for {workspace.current?.name ?? "this workspace"}: how the drafting rounds compare, whether the gate can
        still fail, and which reviewer rejections now run as regression tests.
      </p>
    </div>
    <Button variant="secondary" onclick={jumpToRun}>Run evals</Button>
  </header>

  <Glance {data} />
  <RoundsSection {data} />
  <NegativeControlsSection {data} />
  <CasesSection {data} />
  <RunEvalsSection {data} />
</div>

<style>
  .evals {
    /* Contains absolutely positioned descendants (visually-hidden text) inside main's scroller. */
    position: relative;
    /* Sections lay out against the view's own width (the rail and window size vary). */
    container: evals / inline-size;
    max-width: 1180px;
    margin: 0 auto;
    padding: var(--s-7) var(--s-7) var(--s-8);
  }
  @media (max-width: 720px) {
    .evals {
      padding: var(--s-5) var(--s-4) var(--s-7);
    }
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: var(--s-4);
    flex-wrap: wrap;
  }
  .lede {
    margin-top: var(--s-2);
    max-width: 68ch;
    line-height: var(--lh-prose);
  }
</style>
