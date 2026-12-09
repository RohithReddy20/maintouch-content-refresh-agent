<script lang="ts">
  import { tick } from "svelte";
  import { flip } from "svelte/animate";
  import { listEvalCases, listRules } from "$lib/api";
  import { int } from "$lib/format";
  import { DUR, reducedMotion, sink } from "$lib/motion";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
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
  const pendingCount = $derived(counts?.pending ?? null);

  const options = $derived<{ value: Filter; label: string; count?: number | null }[]>([
    { value: "pending", label: "Waiting", count: counts?.pending ?? null },
    { value: "accepted", label: "Accepted", count: counts?.accepted ?? null },
    { value: "dismissed", label: "Dismissed", count: counts?.dismissed ?? null },
    { value: "all", label: "All", count: counts ? counts.pending + counts.accepted + counts.dismissed : null },
  ]);

  /*
   * Motion only after a decision you made (R8, R9): the decided row fades out of layout at once while the rows below
   * FLIP up in 200ms. Filter switches and live reloads swap the list with no motion.
   */
  const decided = new Set<string>();
  let flipMs = $state(0);

  function leave(node: Element, { id }: { id: string }) {
    if (!decided.has(id)) return { duration: 0 };
    return sink(node, { duration: DUR.exit });
  }

  function onFilter() {
    decided.clear();
    flipMs = 0;
  }

  function onRuleDecided(id: string) {
    decided.add(id);
    flipMs = reducedMotion() ? 0 : DUR.reorder;
    rules.load();
    cases.load();
    ondecided();
  }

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
</script>

<Section
  id="rules"
  title="Proposed rules"
  lede="Each edit you reject in the Inbox proposes one rule. Accept it to teach the agent; dismiss it to leave the brand profile as it is."
>
  {#snippet count()}
    {#if pendingCount}
      <span class="waiting num">{int(pendingCount)}<span class="visually-hidden"> waiting for your decision</span></span>
    {/if}
  {/snippet}
  {#snippet aside()}
    <Segmented {options} bind:value={filter} label="Show rules by status" testidPrefix="rule-filter" onchange={onFilter} />
  {/snippet}

  {#if missingRule}
    <p class="muted">The linked rule isn't in this workspace any more.</p>
  {/if}

  {#if rules.pending}
    <Loading label="Loading proposed rules" />
  {:else if rules.error && !rules.data}
    <ErrorNotice error={rules.error} retry={rules.load} />
  {:else if rules.data}
    {#if rules.data.items.length === 0}
      <div class="empty">
        {#if filter === "pending" || filter === "all"}
          <p class="title">Nothing to decide</p>
          <p class="muted">
            A rule appears here when you reject an edit in the <a href={router.href("inbox")}>Inbox</a>. Accepting it teaches the agent
            not to make that mistake again.
          </p>
        {:else}
          <p class="title">No {filter} rules yet</p>
          <p class="muted">Rules move here once you {filter === "accepted" ? "accept" : "dismiss"} them.</p>
        {/if}
      </div>
    {:else}
      <ul class="list" aria-busy={rules.loading}>
        {#each rules.data.items as r (r.id)}
          <li
            data-testid="rule-item"
            data-rule-id={r.id}
            data-status={r.status}
            class:hl={highlighted === r.id}
            animate:flip={{ duration: flipMs }}
            out:leave={{ id: r.id }}
          >
            <RuleItem
              rule={r}
              evalCase={r.evalCaseId ? caseById.get(r.evalCaseId) : undefined}
              appliedVersion={r.appliedProfileId ? (versionById.get(r.appliedProfileId) ?? null) : null}
              {activeVersion}
              ondecided={onRuleDecided}
            />
          </li>
        {/each}
      </ul>
      {#if rules.data.total > rules.data.items.length}
        <p class="muted">Showing the latest {int(rules.data.items.length)} of {int(rules.data.total)}.</p>
      {/if}
    {/if}
  {/if}
</Section>

<style>
  /* Awaiting your decision: the count is orange, like the Inbox count in the sidebar. */
  .waiting {
    min-width: 20px;
    padding: 0 5px;
    border-radius: var(--r-1);
    background: var(--signal);
    color: var(--ink);
    font-size: var(--t-meta);
    font-weight: 600;
    line-height: 18px;
    text-align: center;
  }
  .list {
    position: relative;
    list-style: none;
    margin: 0;
    padding: 0;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .list > li {
    background: var(--surface);
    border-radius: var(--r-2);
  }
  .list > li + li {
    border-top: 1px solid var(--line);
    border-radius: 0;
  }
  .list > li.hl {
    box-shadow: inset 2px 0 0 var(--ink);
  }
  .empty {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-5);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .empty .muted {
    max-width: var(--measure);
  }
</style>
