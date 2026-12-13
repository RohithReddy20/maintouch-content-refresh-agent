<script lang="ts">
  import { ApiError } from "$lib/api";
  import { router, VIEW_LABELS, type ViewName } from "$lib/router.svelte";
  import NavRail from "$lib/shell/NavRail.svelte";
  import TabBar from "$lib/shell/TabBar.svelte";
  import TopBar from "$lib/shell/TopBar.svelte";
  import { live } from "$lib/sse.svelte";
  import { toast } from "$lib/toast.svelte";
  import { untrack, type Component } from "svelte";
  import WorkspacePicker from "$lib/shell/WorkspacePicker.svelte";
  import WebsiteActivity from "$lib/shell/WebsiteActivity.svelte";
  import ArchivedWebsite from "./views/ArchivedWebsite.svelte";
  import WebsiteSettings from "$lib/shell/WebsiteSettings.svelte";
  import WebsiteForm from "./views/onboarding/WebsiteForm.svelte";
  import SetupStatus from "./views/onboarding/SetupStatus.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Toasts from "$lib/ui/Toasts.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import NewRefresh from "./views/inbox/NewRefresh.svelte";
  import InboxView from "./views/inbox/InboxView.svelte";

  // The inbox is the landing view and ships in the main bundle; the other four load on first visit, and are fetched
  // in the background once the inbox has rendered, so switching views doesn't wait on the network.
  type LazyView = Exclude<ViewName, "inbox">;
  const LOADERS: Record<LazyView, () => Promise<{ default: Component }>> = {
    aeo: () => import("./views/aeo/AeoView.svelte"),
    brand: () => import("./views/brand/BrandView.svelte"),
    runs: () => import("./views/runs/RunsView.svelte"),
    evals: () => import("./views/evals/EvalsView.svelte"),
  };
  let views = $state.raw<Partial<Record<LazyView, Component>>>({});
  let viewError = $state.raw<{ view: LazyView; error: unknown } | null>(null);
  function loadView(v: LazyView) {
    if (views[v]) return;
    LOADERS[v]().then(
      (m) => (views = { ...views, [v]: m.default }),
      (error: unknown) => (viewError = { view: v, error }),
    );
  }
  $effect(() => {
    const v = router.view;
    if (v !== "inbox") untrack(() => loadView(v));
  });
  $effect(() => {
    const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 1500));
    idle(() => (Object.keys(LOADERS) as LazyView[]).forEach((v) => untrack(() => loadView(v))));
  });
  function retryView(v: LazyView) {
    viewError = null;
    loadView(v);
  }

  // Workspace detail follows the selected id; the live stream follows the workspace.
  const requestedSite = $derived(router.query.ws);
  $effect(() => {
    void requestedSite;
    untrack(workspace.load);
  });
  $effect(() => {
    const id = workspace.current?.id ?? null;
    untrack(() => live.connect(id));
  });
  $effect(() => live.subscribe(["website.activity"], event => {
    if (!event || (event.type === "website.activity" && event.workspaceId === workspace.id)) void workspace.reload();
  }));
  let pickerOpen = $state(false);
  const archived = $derived(!!workspace.current?.archivedAt);
  const hasSites = $derived(workspace.list.length > 0);
  const legacySettings = $derived(router.view === "brand" && router.query.section === "settings");
  const adding = $derived(router.query.setup === "new");
  const needsSetup = $derived(!!workspace.current && workspace.current.runs.total === 0 && (!workspace.current.brandProfile || !workspace.current.pages.total));
  const showStatus = $derived(router.query.setup === "progress" || needsSetup);
  const canNavigate = $derived(!!workspace.current && !adding && !showStatus && !archived);

  // A new view, selected item or workspace starts at the top.
  let mainEl = $state<HTMLElement | null>(null);
  $effect(() => {
    void router.view;
    void router.query.setup;
    void router.query.section;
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
      router.setQuery({ gsc: null, section: "priorities", source: "open" });
    });
  });

  // `g` then i / a / b / r / e switches view (Linear's vocabulary). Captured at the window so the second key never
  // reaches a view's own shortcuts (a hunk card's `a` = approve). Off while typing or with modifiers.
  const GO_KEYS: Record<string, ViewName> = { i: "inbox", a: "aeo", b: "brand", r: "runs", e: "evals" };
  let goPending = 0;
  function isTyping(t: EventTarget | null): boolean {
    const el = t as HTMLElement | null;
    return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
  }
  function onKey(e: KeyboardEvent) {
    if (!canNavigate || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector("dialog[open]")) return;
    const now = Date.now();
    if (goPending && now - goPending < 1200) {
      const view = GO_KEYS[e.key.toLowerCase()];
      goPending = 0;
      if (view) {
        e.preventDefault();
        e.stopPropagation();
        router.go(view);
      }
      return;
    }
    if (e.key === "g") {
      goPending = now;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // Counts in the top bar and rail stay current.
  $effect(() =>
    live.subscribe(["run.created", "run.state", "brand.changed", "rule.decided", "crawl", "publication", "rollback"], () => {
      workspace.load();
    }),
  );
</script>

<svelte:head>
  <title>{adding || (!workspace.id && !workspace.loading) ? "Add a website" : showStatus ? "Website setup" : VIEW_LABELS[router.view]}{workspace.current ? ` · ${workspace.current.name}` : ""} · Content Refresh</title>
</svelte:head>
<svelte:window onkeydowncapture={onKey} />

<div class="app">
  {#if hasSites}<NavRail onpick={() => (pickerOpen = true)} setup={!canNavigate} />{/if}
  <div class="main">
    <TopBar onpick={() => (pickerOpen = true)} {hasSites} setup={!canNavigate} />
    <main bind:this={mainEl} class:with-tabs={canNavigate}>
      {#if adding}
        <WebsiteForm canCancel={hasSites} />
      {:else if workspace.error && !workspace.current}
        <div class="pad recover">
          <ErrorNotice error={workspace.error} retry={workspace.reload} />
          {#if requestedSite && workspace.error instanceof ApiError && [400, 404].includes(workspace.error.status)}
            <a href={router.href("inbox", null, { ws: null })}>{hasSites ? "Return to a saved website" : "Set up a website"}</a>
          {/if}
        </div>
      {:else if !workspace.current}
        {#if workspace.loading || workspace.id}
          <div class="pad"><Loading label="Loading workspace" /></div>
        {:else}
          <WebsiteForm canCancel={false} />
        {/if}
      {:else}
        {#key workspace.current.id}
          {#if archived}
            <ArchivedWebsite site={workspace.current} />
          {:else if showStatus}
            <SetupStatus site={workspace.current} />
          {:else if router.view === "inbox"}
            <InboxView />
          {:else if views[router.view]}
            {@const View = views[router.view]!}
            <View />
          {:else if viewError && viewError.view === router.view}
            {@const failed = viewError.view}
            <div class="pad"><ErrorNotice error={viewError.error} retry={() => retryView(failed)} /></div>
          {:else}
            <div class="pad"><Loading label="Loading {VIEW_LABELS[router.view]}" /></div>
          {/if}
        {/key}
      {/if}
    </main>
  </div>
  {#if canNavigate}<TabBar />{/if}
  <WorkspacePicker bind:open={pickerOpen} />
  {#if workspace.current && !adding && ((router.query.settings === "archive" && !archived) || (router.query.settings === "restore" && archived))}
    {#key workspace.current.id}
      <WebsiteActivity site={workspace.current} archive={!archived} />
    {/key}
  {/if}
  {#if workspace.current && !archived && (router.query.settings === "website" || router.query.settings === "publishing" || legacySettings) && !adding}
    {#key workspace.current.id}
      <WebsiteSettings site={workspace.current}
        start={router.query.settings === "publishing" ? "Publishing" : legacySettings ? "Refreshes" : "Site"}
        onclose={() => router.setQuery({ settings: null, ...(legacySettings ? { section: null } : {}) })} />
    {/key}
  {/if}
  {#if canNavigate && workspace.current && router.query.draft && !router.query.settings && !legacySettings}
    {#key workspace.current.id + router.query.draft}<NewRefresh />{/key}
  {/if}
  <Toasts />
</div>

<style>
  .app {
    display: flex;
    height: 100vh;
    height: 100dvh;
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
    overscroll-behavior: contain;
  }
  .pad {
    padding: var(--s-6);
  }
  .recover { display: grid; gap: var(--s-3); justify-items: start; }
  @media (max-width: 899px) {
    main.with-tabs {
      scroll-padding-bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + 12px);
      padding-bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px));
    }
    .pad {
      padding: var(--s-4);
    }
  }
</style>
