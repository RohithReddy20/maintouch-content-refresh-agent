<script lang="ts">
  import { getEvalRun } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import SuiteResult from "./SuiteResult.svelte";

  let { ws, id }: { ws: string; id: string } = $props();

  const run = resource((signal) => getEvalRun(ws, id, signal));
  $effect(() => {
    void run.load();
  });
</script>

{#if run.error && !run.data}
  <ErrorNotice error={run.error} retry={run.load} />
{:else if !run.data}
  <Loading label="Loading the suite run" lines={2} />
{:else}
  <SuiteResult run={run.data} testid="eval-suite-run-detail" />
{/if}
