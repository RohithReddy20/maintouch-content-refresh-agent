<script lang="ts">
  import { router } from "$lib/router.svelte";
  import NavRail from "$lib/shell/NavRail.svelte";
  import TopBar from "$lib/shell/TopBar.svelte";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import { untrack } from "svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Toasts from "$lib/ui/Toasts.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import AeoView from "./views/aeo/AeoView.svelte";
  import BrandView from "./views/brand/BrandView.svelte";
  import EvalsView from "./views/evals/EvalsView.svelte";
  import InboxView from "./views/inbox/InboxView.svelte";
  import RunsView from "./views/runs/RunsView.svelte";

  // Workspace detail follows the selected id; the live stream follows the workspace.
  $effect(() => {
    void workspace.id;
    workspace.load();
  });
  $effect(() => {
    live.connect(workspace.id);
  });
  // A new view, selected item or workspace starts at the top.
  let mainEl = $state<HTMLElement | null>(null);
  $effect(() => {
    void router.view;
    void workspace.id;
    if (mainEl) mainEl.scrollTop = 0;
  });

  // Back from Google OAuth (`#/aeo?ws=…&gsc=connected|no_property|error`): say what happened, then drop the flag.
  $effect(() => {
    const outcome = router.query.gsc;
    if (!outcome) return;
    untrack(() => {
      if (outcome === "connected") {
        toast.push({ tone: "ok", title: "Search Console connected", body: "Switch the data source to Live GSC OAuth to rank pages on live data." });
      } else if (outcome === "no_property") {
        toast.push({ tone: "warn", title: "Connected, but no matching property", body: "Add this site to Search Console with this Google account, then connect again." });
      } else {
        toast.push({ tone: "bad", title: "Search Console was not connected", body: "Try Connect GSC again. The callback page showed the reason." });
      }
      router.setQuery({ gsc: null });
    });
  });

  // Counts in the top bar and rail stay current.
  $effect(() =>
    live.subscribe(["run.created", "run.state", "rule.decided", "crawl", "publication", "rollback"], () => {
      workspace.load();
    }),
  );
</script>

<div class="app">
  <NavRail />
  <div class="main">
    <TopBar />
    <main bind:this={mainEl}>
      {#if workspace.error && !workspace.current}
        <div class="pad"><ErrorNotice error={workspace.error} retry={workspace.reload} /></div>
      {:else if !workspace.current}
        {#if workspace.loading || !workspace.id}
          {#if !workspace.loading && workspace.list.length === 0 && workspace.id === null}
            <EmptyState title="No workspace yet">Run <code>pnpm m1:run</code> to crawl a site and seed the first workspace.</EmptyState>
          {:else}
            <div class="pad"><Loading label="Loading workspace" /></div>
          {/if}
        {:else}
          <div class="pad"><Loading label="Loading workspace" /></div>
        {/if}
      {:else}
        {#key workspace.current.id}
          {#if router.view === "inbox"}
            <InboxView />
          {:else if router.view === "brand"}
            <BrandView />
          {:else if router.view === "runs"}
            <RunsView />
          {:else if router.view === "aeo"}
            <AeoView />
          {:else}
            <EvalsView />
          {/if}
        {/key}
      {/if}
    </main>
  </div>
  <Toasts />
</div>

<style>
  .app {
    display: flex;
    height: 100vh;
    min-height: 0;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  main {
    position: relative; /* contains visually-hidden text so it never extends the document */
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .pad {
    padding: var(--s-6);
  }
  @media (max-width: 900px) {
    .app {
      flex-direction: column;
    }
    .main {
      min-height: 0;
      flex: 1;
    }
  }
</style>
