<script lang="ts">
  import { getBannedClaims, getLocked } from "$lib/api";
  import { humanize, int, plural, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { lockReasonProse } from "./brand-format";
  import Section from "./Section.svelte";

  let {
    workspaceId,
    lockedPaths,
    revision,
  }: {
    workspaceId: string;
    /** `workspace.current.lockedPaths`: every path a run may not touch. */
    lockedPaths: string[];
    /** Bumped when the active brand profile changes (rule accepted). */
    revision: number;
  } = $props();

  const locked = resource((signal) => getLocked(workspaceId, signal));
  const banned = resource((signal) => getBannedClaims(workspaceId, signal));

  $effect(() => {
    void revision;
    locked.load();
  });
  $effect(() => {
    void revision;
    banned.load();
  });

  const pages = $derived(locked.data?.lockedPages ?? []);
  /** Locked paths with no crawled page behind them (still enforced if a page appears later). */
  const uncrawled = $derived.by(() => {
    const seen = new Set(pages.map((p) => p.path));
    const all = new Set([...lockedPaths, ...(locked.data?.lockedPaths ?? [])]);
    return [...all].filter((p) => !seen.has(p));
  });

  const sectionsByPath = $derived.by(() => {
    const groups = new Map<string, NonNullable<typeof locked.data>["lockedSections"]>();
    for (const s of locked.data?.lockedSections ?? []) {
      const list = groups.get(s.path) ?? [];
      list.push(s);
      groups.set(s.path, list);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  });

  const phrases = $derived((banned.data?.items ?? []).filter((b) => b.kind === "phrase"));
  const patterns = $derived((banned.data?.items ?? []).filter((b) => b.kind === "regex"));
  const invalid = $derived((banned.data?.items ?? []).filter((b) => !b.valid).length);

  function showRule(ruleId: string) {
    router.setQuery({ rule: ruleId });
    document.getElementById("brand-rules")?.scrollIntoView({ block: "start" });
  }
</script>

<Section
  id="locks"
  title="Locks and guardrails"
  lede="Pages and sections the agent never edits, and claims it may never make. Deterministic invariants enforce both on every hunk."
>
  <div class="part">
    <h3>Locked pages <span class="num muted">{int(lockedPaths.length)}</span></h3>
    {#if locked.pending}
      <Loading label="Loading locked pages" />
    {:else if locked.error && !locked.data}
      <ErrorNotice error={locked.error} retry={locked.load} />
    {:else if pages.length === 0 && uncrawled.length === 0}
      <EmptyState title="No locked pages">Core pages such as / and /pricing lock automatically at the next crawl.</EmptyState>
    {:else}
      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th scope="col">Path</th>
              <th scope="col">Page</th>
              <th scope="col">Why it's locked</th>
            </tr>
          </thead>
          <tbody>
            {#each pages as p (p.pageId)}
              <tr>
                <td class="path"><ExternalLink href={p.url}>{p.path}</ExternalLink></td>
                <td>
                  {p.title ?? "Untitled"}
                  <span class="muted small">({humanize(p.pageType).toLowerCase()})</span>
                </td>
                <td>
                  <ul class="reasons">
                    {#each p.reasons as r (r)}<li>{lockReasonProse(r)}</li>{/each}
                  </ul>
                </td>
              </tr>
            {/each}
            {#each uncrawled as path (path)}
              <tr>
                <td class="path"><code>{path}</code></td>
                <td class="muted">Not crawled yet</td>
                <td>{lockReasonProse("brand_profile")}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>

  {#if locked.data && sectionsByPath.length}
    <details class="part">
      <summary>
        {plural(locked.data.lockedSections.length, "locked section")} on {plural(sectionsByPath.length, "page")}
      </summary>
      <div class="sections">
        {#each sectionsByPath as [path, list] (path)}
          <div class="sgroup">
            <p class="spath"><code>{path}</code></p>
            <ul class="small">
              {#each list as s, i (s.anchor + i)}
                <li>
                  {s.heading ?? `#${s.anchor}`}
                  <span class="muted">
                    {s.source === "brand_profile" ? "brand profile" : "page flag"}{s.reason ? `, ${s.reason}` : ""}
                  </span>
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      </div>
    </details>
  {/if}

  <div class="part">
    <h3>Banned claims <span class="num muted">{int(banned.data?.items.length ?? 0)}</span></h3>
    {#if banned.pending}
      <Loading label="Loading banned claims" />
    {:else if banned.error && !banned.data}
      <ErrorNotice error={banned.error} retry={banned.load} />
    {:else if banned.data}
      <p class="small muted">
        From brand profile v{banned.data.version}. The banned-claims invariant blocks any hunk containing one.
        {#if invalid}<Badge tone="bad">{plural(invalid, "pattern")} won't compile</Badge>{/if}
      </p>
      {#if banned.data.items.length === 0}
        <EmptyState title="No banned claims">Accepting a rule from an unverified-claim rejection adds one.</EmptyState>
      {:else}
        <ul class="phrases">
          {#each phrases as b (b.pattern)}
            <li>
              “{b.pattern}”
              {#if !b.valid}<Badge tone="bad">Won't compile</Badge>{/if}
              {#if b.fromRule}
                <button type="button" class="link xsmall" onclick={() => showRule(b.fromRule!.id)}>
                  added by a rule{b.fromRule.decidedAt ? ` ${relTime(b.fromRule.decidedAt)}` : ""}
                </button>
              {/if}
            </li>
          {/each}
        </ul>
        {#if patterns.length}
          <details>
            <summary class="small">{plural(patterns.length, "pattern")} (regular expressions)</summary>
            <ul class="patterns">
              {#each patterns as b (b.pattern)}
                <li>
                  <code>{b.pattern}</code>
                  {#if !b.valid}<Badge tone="bad">Won't compile</Badge>{/if}
                  {#if b.fromRule}
                    <button type="button" class="link xsmall" onclick={() => showRule(b.fromRule!.id)}>added by a rule</button>
                  {/if}
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      {/if}
    {/if}
  </div>
</Section>

<style>
  .part {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  h3 {
    font-size: var(--t-md);
  }
  .table-wrap {
    overflow-x: auto;
  }
  .path {
    white-space: nowrap;
  }
  .reasons {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
  }
  .sections {
    margin-top: var(--s-3);
    columns: 2 320px;
    column-gap: var(--s-6);
  }
  .sgroup {
    break-inside: avoid;
    margin-bottom: var(--s-3);
  }
  .sgroup ul {
    margin: 2px 0 0;
    padding-left: 1.1em;
  }
  .phrases {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-2);
  }
  .phrases li {
    padding: 2px 8px;
    border: 1px solid var(--hair-strong);
    border-radius: var(--r-sm);
    background: var(--card);
    font-size: var(--t-sm);
  }
  .patterns {
    list-style: none;
    margin: var(--s-2) 0 0;
    padding: 0;
    display: grid;
    gap: var(--s-1);
    font-size: var(--t-xs);
  }
  .patterns code {
    overflow-wrap: anywhere;
  }
  .link {
    border: 0;
    background: transparent;
    padding: 0;
    color: var(--act);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
  }
</style>
