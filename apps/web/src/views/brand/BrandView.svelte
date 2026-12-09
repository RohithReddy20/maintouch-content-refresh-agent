<script lang="ts">
  import { tick } from "svelte";
  import { getBrand, getHealth, listBrandVersions } from "$lib/api";
  import { int } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router, VIEW_LABELS } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import PageHeader from "$lib/ui/PageHeader.svelte";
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
  const pendingRules = $derived(brand.data?.rules.pending ?? null);

  interface IndexEntry {
    id: string;
    label: string;
    count: string | null;
    /** Accessible wording for the count. */
    countLabel?: string;
    /** Orange: something here waits for your decision. */
    yours?: boolean;
  }

  // Your move first (DESIGN_PLAN §1), then what the agent believes, then settings.
  const groups = $derived<{ label: string; entries: IndexEntry[] }[]>([
    {
      label: "Your move",
      entries: [
        {
          id: "rules",
          label: "Proposed rules",
          count: pendingRules ? int(pendingRules) : null,
          countLabel: `${pendingRules ?? 0} waiting for your decision`,
          yours: !!pendingRules,
        },
        {
          id: "findings",
          label: "Site problems",
          count: findingsCount === null ? null : int(findingsCount),
          countLabel: `${findingsCount ?? 0} problems`,
        },
      ],
    },
    {
      label: "What the agent believes",
      entries: [
        { id: "profile", label: "Brand profile", count: brand.data ? `v${brand.data.profile.version}` : null, countLabel: "active version" },
        { id: "facts", label: "Fact store", count: brand.data ? int(brand.data.facts.total) : null, countLabel: "facts" },
        { id: "locks", label: "Locks and banned claims", count: int(current.lockedPaths.length), countLabel: "locked pages" },
        { id: "settings", label: "Workspace settings", count: null },
      ],
    },
  ]);
  const sectionIds = $derived(groups.flatMap((g) => g.entries.map((e) => e.id)));

  let activeSection = $state("rules");
  let root = $state<HTMLElement | null>(null);

  // Jumps are instant: no smooth scroll on navigation (R1).
  function jump(event: MouseEvent, id: string) {
    event.preventDefault();
    activeSection = id;
    document.getElementById(`brand-${id}`)?.scrollIntoView({ block: "start" });
    document.getElementById(`brand-${id}-title`)?.focus({ preventScroll: true });
  }

  // Highlight the section being read: the last one whose top has passed a reading line near the top of the view.
  $effect(() => {
    if (!root || !ready) return;
    const scroller = root.closest("main");
    if (!scroller) return;
    const ids = sectionIds;
    const onScroll = () => {
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
      if (atBottom) {
        activeSection = ids[ids.length - 1]!;
        return;
      }
      const line = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.3;
      let found = ids[0]!;
      for (const id of ids) {
        const el = document.getElementById(`brand-${id}`);
        if (el && el.getBoundingClientRect().top <= line) found = id;
      }
      activeSection = found;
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
  <div class="head">
    <PageHeader
      title={VIEW_LABELS.brand}
      lede="What the agent may say about {current.name}, and what your rejections have taught it."
    />
  </div>

  <nav class="index" aria-label="Sections on this page">
    {#each groups as g (g.label)}
      <p class="group">{g.label}</p>
      <ul>
        {#each g.entries as e (e.id)}
          <li>
            <a
              href={router.href("brand", null, { section: e.id })}
              class:on={activeSection === e.id}
              aria-current={activeSection === e.id ? "location" : undefined}
              onclick={(ev) => jump(ev, e.id)}
            >
              <span>{e.label}</span>
              {#if e.count !== null}
                <span class="count num" class:yours={e.yours}>
                  {e.count}{#if e.countLabel}<span class="visually-hidden"> {e.countLabel}</span>{/if}
                </span>
              {/if}
            </a>
          </li>
        {/each}
      </ul>
    {/each}
  </nav>

  <div class="content">
    <RulesQueue
      {workspaceId}
      counts={brand.data?.rules ?? null}
      versions={versions.data?.items ?? []}
      activeVersion={brand.data?.profile.version ?? null}
      ondecided={onDecided}
    />
    <SiteFindings {health} />
    <ProfileSection {brand} {versions} />
    <FactStore {workspaceId} summary={brand.data?.facts ?? null} />
    <LocksSection {workspaceId} lockedPaths={current.lockedPaths} revision={profileRevision} />
    <SettingsForm {current} />
  </div>
</div>

<style>
  .brand {
    /* Contain absolutely positioned descendants (visually-hidden text, leaving rows) inside main's scroll box. */
    position: relative;
    display: grid;
    grid-template-columns: 208px minmax(0, 1fr);
    grid-template-areas:
      "head head"
      "index content";
    column-gap: var(--s-7);
    row-gap: var(--s-7);
    max-width: 1280px;
    padding: var(--s-7) var(--s-7) var(--s-8);
  }
  .head {
    grid-area: head;
    min-width: 0;
  }
  .index {
    grid-area: index;
    position: sticky;
    top: var(--s-7);
    align-self: start;
    display: grid;
    gap: var(--s-1);
  }
  .group {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    padding: 0 var(--s-3);
  }
  .group:not(:first-child) {
    margin-top: var(--s-4);
  }
  .index ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
  }
  .index a {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--s-2);
    min-height: 32px;
    padding: 0 var(--s-2) 0 var(--s-3);
    border-radius: var(--r-1);
    color: var(--text-2);
    text-decoration: none;
    font-weight: 500;
    transition:
      background-color var(--d-hover) var(--ease-out),
      color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .index a:hover {
      color: var(--ink);
      background: var(--wash);
    }
  }
  /* Where you are: ink text and a 2px ink bar, like the sidebar. Orange stays for "your move". */
  .index a.on {
    color: var(--ink);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--line);
  }
  .index a.on::before {
    content: "";
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 2px;
    background: var(--ink);
  }
  .count {
    font-size: var(--t-meta);
    color: var(--text-2);
    font-weight: 500;
  }
  .count.yours {
    min-width: 20px;
    padding: 0 5px;
    border-radius: var(--r-1);
    background: var(--signal);
    color: var(--ink);
    font-weight: 600;
    line-height: 18px;
    text-align: center;
  }
  .content {
    grid-area: content;
    display: grid;
    gap: var(--s-6);
    min-width: 0;
  }
  .content > :global(section:first-child) {
    border-top: 0;
    padding-top: 0;
  }
  @media (max-width: 1279px) {
    .brand {
      padding: var(--s-6) var(--s-6) var(--s-8);
      column-gap: var(--s-6);
    }
  }
  /* Below 1200px the page itself is the index: one column, no sideways nav. */
  @media (max-width: 1199px) {
    .brand {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas:
        "head"
        "content";
    }
    .index {
      display: none;
    }
  }
  @media (max-width: 899px) {
    .brand {
      padding: var(--s-4) var(--s-4) var(--s-8);
      row-gap: var(--s-6);
    }
    .content {
      gap: var(--s-5);
    }
  }
</style>
