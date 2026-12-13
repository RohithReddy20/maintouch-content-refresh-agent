<script lang="ts">
  import { getBrand, getHealth, listBrandVersions } from "$lib/api";
  import { int } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router, VIEW_LABELS } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import SectionNav from "$lib/ui/SectionNav.svelte";
  import PageHeader from "$lib/ui/PageHeader.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import FactStore from "./FactStore.svelte";
  import LocksSection from "./LocksSection.svelte";
  import ProfileSection from "./ProfileSection.svelte";
  import RulesQueue from "./RulesQueue.svelte";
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
    live.subscribe(["rule.proposed", "brand.changed", "rule.decided"], (event) => {
      brand.load();
      if (!event || event.type === "rule.decided" || event.type === "brand.changed") {
        versions.load();
        profileRevision++;
      }
    }),
  );
  $effect(() =>
    live.subscribe(["health", "offer.reviewed", "crawl"], (event) => {
      if (event?.type === "crawl" && event.status === "finished") profileRevision++;
      if (!event || event.type === "health" || event.type === "offer.reviewed" || (event.type === "crawl" && event.status === "finished")) health.load();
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

  const links = $derived([
    { id: "rules", label: "Proposed rules", count: pendingRules ? int(pendingRules) : null },
    { id: "findings", label: "Site problems", count: findingsCount === null ? null : int(findingsCount) },
    { id: "profile", label: "Brand profile", count: brand.data ? `v${brand.data.profile.version}` : null },
    { id: "facts", label: "Facts", count: brand.data ? int(brand.data.facts.total) : null },
    { id: "locks", label: "Locks", count: int(current.lockedPaths.length) },
    { id: "settings", label: "Settings" },
  ]);

  // Pick a starting point once. Accepting the last rule should leave the reviewer in the queue.
  let initial = $state<string | null>(null);
  $effect(() => {
    if (ready && !initial) initial = pendingRules ? "rules" : findingsCount ? "findings" : "profile";
  });
  const section = $derived(router.query.section === "settings" ? initial : router.query.rule ? "rules" :
    links.find((entry) => entry.id === router.query.section)?.id ?? initial);
</script>

<div class="brand" data-testid={ready ? "view-brand" : undefined} aria-busy={!ready}>
  <PageHeader title={VIEW_LABELS.brand} lede="Review what {current.name} can say, which pages are protected and what changes need your approval." />
  <SectionNav label="Brand sections" active={section ?? ""} {links} />
  <div class="content">
    {#if section === "rules"}
      <RulesQueue
        {workspaceId}
        counts={brand.data?.rules ?? null}
        versions={versions.data?.items ?? []}
        activeVersion={brand.data?.profile.version ?? null}
        ondecided={onDecided}
      />
    {:else if section === "findings"}
      <SiteFindings {health} />
    {:else if section === "profile"}
      <ProfileSection {brand} {versions} />
    {:else if section === "facts"}
      <FactStore {workspaceId} revision={profileRevision} onchanged={onDecided} summary={brand.data?.facts ?? null} />
    {:else if section === "locks"}
      <LocksSection {workspaceId} profile={brand.data?.profile ?? null} onchanged={onDecided} lockedPaths={current.lockedPaths} revision={profileRevision} />
    {/if}
  </div>
</div>

<style>
  .brand {
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-5);
    max-width: 1280px;
    padding: var(--s-7) var(--s-7) var(--s-8);
  }
  .content { min-width: 0; }
  .content :global(section[id^="brand-"]) { border-top: 0; padding-top: 0; }
  @media (max-width: 1279px) {
    .brand { padding: var(--s-6); }
  }
  @media (max-width: 899px) {
    .brand { padding: var(--s-4) var(--s-4) var(--s-8); gap: var(--s-4); }
  }
</style>
