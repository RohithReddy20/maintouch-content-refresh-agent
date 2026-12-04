<script lang="ts">
  import { tick } from "svelte";
  import { getBrand, getHealth, listBrandVersions } from "$lib/api";
  import { int } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router, VIEW_LABELS } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import FactStore from "./FactStore.svelte";
  import LocksSection from "./LocksSection.svelte";
  import ProfileSection from "./ProfileSection.svelte";
  import RulesQueue from "./RulesQueue.svelte";
  import SettingsForm from "./SettingsForm.svelte";
  import SiteFindings from "./SiteFindings.svelte";

  // App.svelte mounts this view (keyed on the workspace id) only once `workspace.current` has loaded.
  const current = $derived(workspace.current!);
  const workspaceId = $derived(current.id);

  const health = resource((signal) => getHealth(workspaceId, signal));
  const brand = resource((signal) => getBrand(workspaceId, signal));
  const versions = resource((signal) => listBrandVersions(workspaceId, signal));

  $effect(() => {
    health.load();
  });
  $effect(() => {
    brand.load();
  });
  $effect(() => {
    versions.load();
  });

  /** Bumped whenever the active brand profile may have changed, so dependent sections refetch. */
  let profileRevision = $state(0);

  function profileChanged() {
    brand.load();
    versions.load();
    profileRevision++;
  }

  $effect(() =>
    live.subscribe(["rule.proposed", "rule.decided"], (event) => {
      brand.load();
      if (!event || event.type === "rule.decided") {
        versions.load();
        profileRevision++;
      }
    }),
  );
  $effect(() =>
    live.subscribe(["health", "crawl"], (event) => {
      if (!event || event.type === "health" || (event.type === "crawl" && event.status === "finished")) health.load();
    }),
  );

  function onDecided() {
    profileChanged();
    void workspace.reload();
  }

  const ready = $derived(!health.pending && !brand.pending);

  const findingsCount = $derived.by(() => {
    const f = health.data?.siteFindings;
    return f ? f.cannibalizationClusters.length + (f.offerCopy ? 1 : 0) : null;
  });

  const sections = $derived([
    { id: "findings", label: "Site findings", meta: findingsCount === null ? null : int(findingsCount) },
    { id: "rules", label: "Proposed rules", meta: brand.data ? int(brand.data.rules.pending) : null, hint: "pending" },
    { id: "profile", label: "Brand profile", meta: brand.data ? `v${brand.data.profile.version}` : null },
    { id: "facts", label: "Fact store", meta: brand.data ? int(brand.data.facts.total) : null },
    { id: "locks", label: "Locks and guardrails", meta: int(current.lockedPaths.length) },
    { id: "settings", label: "Workspace settings", meta: null },
  ]);

  let activeSection = $state("findings");
  let root = $state<HTMLElement | null>(null);

  function reducedMotion(): boolean {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function jump(event: MouseEvent, id: string) {
    event.preventDefault();
    activeSection = id;
    document.getElementById(`brand-${id}`)?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    document.getElementById(`brand-${id}-title`)?.focus({ preventScroll: true });
  }

  // Highlight the section being read: the last one whose top has passed a reading line near the top of the view.
  $effect(() => {
    if (!root || !ready) return;
    const scroller = root.closest("main");
    if (!scroller) return;
    const onScroll = () => {
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
      if (atBottom) {
        activeSection = sections[sections.length - 1]!.id;
        return;
      }
      const line = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.3;
      let current = sections[0]!.id;
      for (const s of sections) {
        const el = document.getElementById(`brand-${s.id}`);
        if (el && el.getBoundingClientRect().top <= line) current = s.id;
      }
      activeSection = current;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => scroller.removeEventListener("scroll", onScroll);
  });

  // Deep link: `?section=<id>` scrolls there once the page has content.
  let deepLinked = false;
  $effect(() => {
    const target = router.query.section;
    if (!ready || deepLinked || !target) return;
    deepLinked = true;
    void tick().then(() => document.getElementById(`brand-${target}`)?.scrollIntoView({ block: "start" }));
  });
</script>

<div class="brand" bind:this={root} data-testid={ready ? "view-brand" : undefined} aria-busy={!ready}>
  <header class="head">
    <h1 class="display">{VIEW_LABELS.brand}</h1>
    <p class="muted">
      What the agent may say about {current.name}, what it has learned from rejected edits, and the site-wide problems a single refresh
      can't fix.
    </p>
  </header>

  <nav class="index" aria-label="Sections on this page">
    <ol>
      {#each sections as s (s.id)}
        <li>
          <a
            href={router.href("brand", null, { section: s.id })}
            class:on={activeSection === s.id}
            aria-current={activeSection === s.id ? "location" : undefined}
            onclick={(e) => jump(e, s.id)}
          >
            <span>{s.label}</span>
            {#if s.meta !== null}<span class="num meta" title={"hint" in s ? `${s.meta} ${s.hint}` : undefined}>{s.meta}</span>{/if}
          </a>
        </li>
      {/each}
    </ol>
  </nav>

  <div class="content">
    <SiteFindings {health} />
    <RulesQueue
      {workspaceId}
      counts={brand.data?.rules ?? null}
      versions={versions.data?.items ?? []}
      activeVersion={brand.data?.profile.version ?? null}
      ondecided={onDecided}
    />
    <ProfileSection {brand} {versions} />
    <FactStore {workspaceId} summary={brand.data?.facts ?? null} />
    <LocksSection {workspaceId} lockedPaths={current.lockedPaths} revision={profileRevision} />
    <SettingsForm {current} />
  </div>
</div>

<style>
  .brand {
    /* Contain absolutely positioned descendants (visually-hidden link text) inside main's scroll box. */
    position: relative;
    display: grid;
    grid-template-columns: 188px minmax(0, 1fr);
    grid-template-areas:
      "head head"
      "index content";
    column-gap: var(--s-7);
    row-gap: var(--s-6);
    max-width: 1240px;
    padding: var(--s-6) var(--s-7) var(--s-8);
  }
  .head {
    grid-area: head;
    display: grid;
    gap: var(--s-1);
    max-width: 80ch;
  }
  .index {
    grid-area: index;
    position: sticky;
    top: var(--s-6);
    align-self: start;
  }
  .index ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
    border-left: 1px solid var(--hair);
  }
  .index a {
    display: flex;
    justify-content: space-between;
    gap: var(--s-2);
    padding: 5px var(--s-3);
    margin-left: -1px;
    border-left: 2px solid transparent;
    color: var(--graphite);
    text-decoration: none;
    font-size: var(--t-sm);
  }
  .index a:hover {
    color: var(--ink);
    background: var(--wash);
  }
  .index a.on {
    color: var(--ink);
    border-left-color: var(--ink);
    font-weight: 500;
  }
  .meta {
    color: var(--faint);
    font-size: var(--t-xs);
  }
  .content {
    grid-area: content;
    display: grid;
    gap: var(--s-8);
    min-width: 0;
  }
  .content > :global(section:first-child) {
    border-top: 0;
    padding-top: 0;
  }
  @media (max-width: 1080px) {
    .brand {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas:
        "head"
        "index"
        "content";
      padding: var(--s-5) var(--s-5) var(--s-8);
    }
    .index {
      position: static;
    }
    .index ol {
      display: flex;
      flex-wrap: wrap;
      gap: var(--s-1) var(--s-3);
      border-left: 0;
    }
    .index a {
      border-left: 0;
      padding: 2px 0;
      margin: 0;
    }
  }
</style>
