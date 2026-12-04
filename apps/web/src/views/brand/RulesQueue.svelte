<script lang="ts">
  import { tick } from "svelte";
  import { listEvalCases, listRules } from "$lib/api";
  import { int } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import RuleItem from "./RuleItem.svelte";
  import Section from "./Section.svelte";
  import type { Brand, BrandVersion, EvalCase } from "./types";

  type Filter = "pending" | "accepted" | "dismissed" | "all";

  let {
    workspaceId,
    counts,
    versions,
    activeVersion,
    ondecided,
  }: {
    workspaceId: string;
    counts: Brand["rules"] | null;
    versions: BrandVersion[];
    activeVersion: number | null;
    ondecided: () => void;
  } = $props();

  // A deep link to one rule (the inbox's "rule proposed" toast) shows every status so the rule is found.
  let filter = $state<Filter>(router.query.rule ? "all" : "pending");

  const rules = resource((signal) => listRules(workspaceId, { status: filter === "all" ? undefined : filter }, signal));
  const cases = resource((signal) => listEvalCases(workspaceId, { kind: "regression" }, signal));

  $effect(() => {
    rules.load();
  });
  $effect(() => {
    cases.load();
  });
  $effect(() =>
    live.subscribe(["rule.proposed", "rule.decided"], () => {
      rules.load();
      cases.load();
    }),
  );

  const caseById = $derived(new Map<string, EvalCase>((cases.data?.items ?? []).map((c) => [c.id, c])));
  const versionById = $derived(new Map(versions.map((v) => [v.id, v.version])));

  const options = $derived<{ value: Filter; label: string; count?: number | null }[]>([
    { value: "pending", label: "Pending", count: counts?.pending ?? null },
    { value: "accepted", label: "Accepted", count: counts?.accepted ?? null },
    { value: "dismissed", label: "Dismissed", count: counts?.dismissed ?? null },
    { value: "all", label: "All", count: counts ? counts.pending + counts.accepted + counts.dismissed : null },
  ]);

  // Scroll to and highlight `?rule=<id>` once it is in the list.
  let highlighted = $state<string | null>(null);
  let handledRule: string | null = null;
  let missingRule = $state(false);
  $effect(() => {
    const id = router.query.rule;
    const items = rules.data?.items;
    if (!id || !items || id === handledRule) return;
    if (!items.some((r) => r.id === id)) {
      if (filter !== "all") filter = "all";
      else if (!rules.loading) missingRule = true;
      return;
    }
    handledRule = id;
    missingRule = false;
    highlighted = id;
    void tick().then(() => {
      document.querySelector(`[data-rule-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
    });
  });

  function decided() {
    rules.load();
    cases.load();
    ondecided();
  }
</script>

<Section id="rules" title="Proposed rules" lede="Each rejected hunk proposes one rule. Accept it to add it to the brand profile as a new version, or dismiss it.">
  {#snippet aside()}
    <Segmented {options} bind:value={filter} label="Filter rules by status" testidPrefix="rule-filter" />
  {/snippet}

  {#if missingRule}
    <p class="small muted">The linked rule isn't in this workspace any more.</p>
  {/if}

  {#if rules.pending}
    <Loading label="Loading proposed rules" />
  {:else if rules.error && !rules.data}
    <ErrorNotice error={rules.error} retry={rules.load} />
  {:else if rules.data}
    {#if rules.data.items.length === 0}
      {#if filter === "pending" || filter === "all"}
        <EmptyState title="No proposed rules">
          Rejecting a hunk in the <a href={router.href("inbox")}>inbox</a> proposes one.
        </EmptyState>
      {:else}
        <EmptyState title="No {filter} rules">Rules move here once you {filter === "accepted" ? "accept" : "dismiss"} them.</EmptyState>
      {/if}
    {:else}
      <ul class="list" aria-busy={rules.loading}>
        {#each rules.data.items as r (r.id)}
          <RuleItem
            rule={r}
            evalCase={r.evalCaseId ? caseById.get(r.evalCaseId) : undefined}
            appliedVersion={r.appliedProfileId ? (versionById.get(r.appliedProfileId) ?? null) : null}
            {activeVersion}
            highlighted={highlighted === r.id}
            ondecided={decided}
          />
        {/each}
      </ul>
      {#if rules.data.total > rules.data.items.length}
        <p class="small muted">Showing the latest {int(rules.data.items.length)} of {int(rules.data.total)}.</p>
      {/if}
    {/if}
  {/if}
</Section>

<style>
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    border-bottom: 1px solid var(--hair);
  }
</style>
