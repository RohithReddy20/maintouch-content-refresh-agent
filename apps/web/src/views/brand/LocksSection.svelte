<script lang="ts">
  import LockEditor from "./LockEditor.svelte";
  import { getBannedClaims, getLocked, type BrandProfileRecord } from "$lib/api";
  import { humanize, int, plural, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { lockReasonProse } from "./brand-format";
  import Section from "./Section.svelte";
  import StatusMark from "./StatusMark.svelte";

  let {
    workspaceId,
    lockedPaths,
    revision,
    profile,
    onchanged,
  }: {
    workspaceId: string;
    /** `workspace.current.lockedPaths`: every path a run may not touch. */
    lockedPaths: string[];
    /** Bumped when the active brand profile changes (rule accepted). */
    revision: number;
    profile: BrandProfileRecord | null;
    onchanged: () => void;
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
    router.go("brand", null, { rule: ruleId, section: "rules" });
  }
</script>

<Section
  id="locks"
  title="Locks and banned claims"
  lede="Pages and sections the agent never edits, and claims it may never make. Automatic checks enforce both on every edit."
>
  {#if profile}<LockEditor {workspaceId} {profile} {onchanged} />{/if}
  <div class="part">
    <h3>Locked pages <span class="muted num">{int(lockedPaths.length)}</span></h3>
    {#if locked.pending}
      <Loading label="Loading locked pages" />
    {:else if locked.error && !locked.data}
      <ErrorNotice error={locked.error} retry={locked.load} />
    {:else if pages.length === 0 && uncrawled.length === 0}
      <div class="empty">
        <p class="title">No locked pages</p>
        <p class="muted">Core pages such as / and /pricing lock automatically at the next crawl.</p>
      </div>
    {:else}
      <table class="data stack">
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
              <th scope="row" class="path"><ExternalLink href={p.url}>{p.path}</ExternalLink></th>
              <td data-label="Page">
                <span>{p.title ?? "Untitled"} <span class="muted">({humanize(p.pageType).toLowerCase()})</span></span>
              </td>
              <td data-label="Why">
                <ul class="reasons">
                  {#each p.reasons as r (r)}<li>{lockReasonProse(r)}</li>{/each}
                </ul>
              </td>
            </tr>
          {/each}
          {#each uncrawled as path (path)}
            <tr>
              <th scope="row" class="path"><code>{path}</code></th>
              <td data-label="Page" class="muted">Not crawled yet</td>
              <td data-label="Why">{lockReasonProse("brand_profile")}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}

    {#if locked.data && sectionsByPath.length}
      <div class="fold">
        <Disclosure title="Locked sections">
          {#snippet summary()}{plural(locked.data!.lockedSections.length, "section")} on {plural(sectionsByPath.length, "page")}{/snippet}
          <div class="sections">
            {#each sectionsByPath as [path, list] (path)}
              <div class="sgroup">
                <p class="spath"><code>{path}</code></p>
                <ul>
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
        </Disclosure>
      </div>
    {/if}
  </div>

  <div class="part">
    <h3>Banned claims <span class="muted num">{int(banned.data?.items.length ?? 0)}</span></h3>
    {#if banned.pending}
      <Loading label="Loading banned claims" />
    {:else if banned.error && !banned.data}
      <ErrorNotice error={banned.error} retry={banned.load} />
    {:else if banned.data}
      <p class="muted">
        From brand profile v{banned.data.version}. The banned-claims check blocks any edit that contains one.
        {#if invalid}<StatusMark tone="bad">{plural(invalid, "pattern")} won't compile</StatusMark>{/if}
      </p>
      {#if banned.data.items.length === 0}
        <div class="empty">
          <p class="title">No banned claims</p>
          <p class="muted">Accepting a rule from an unverified-claim rejection adds one.</p>
        </div>
      {:else}
        <ul class="phrases">
          {#each phrases as b (b.pattern)}
            <li>
              “{b.pattern}”
              {#if !b.valid}<StatusMark tone="bad">Won't compile</StatusMark>{/if}
              {#if b.fromRule}
                <button type="button" class="link" onclick={() => showRule(b.fromRule!.id)}>
                  added by a rule{b.fromRule.decidedAt ? ` ${relTime(b.fromRule.decidedAt)}` : ""}
                </button>
              {/if}
            </li>
          {/each}
        </ul>
        {#if patterns.length}
          <div class="fold">
            <Disclosure title="Banned patterns">
              {#snippet summary()}{plural(patterns.length, "regular expression")}{/snippet}
              <ul class="patterns">
                {#each patterns as b (b.pattern)}
                  <li>
                    <code>{b.pattern}</code>
                    {#if !b.valid}<StatusMark tone="bad">Won't compile</StatusMark>{/if}
                    {#if b.fromRule}
                      <button type="button" class="link" onclick={() => showRule(b.fromRule!.id)}>added by a rule</button>
                    {/if}
                  </li>
                {/each}
              </ul>
            </Disclosure>
          </div>
        {/if}
      {/if}
    {/if}
  </div>
</Section>

<style>
  .part {
    display: grid;
    gap: var(--s-3);
    min-width: 0;
  }
  h3 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  h3 .muted {
    font-weight: 400;
    margin-left: var(--s-1);
  }
  th.path {
    font-size: var(--t-ui);
    font-weight: 400;
    color: var(--ink);
    white-space: normal;
    overflow-wrap: anywhere;
    vertical-align: top;
    border-bottom: 1px solid var(--line);
    padding: 10px var(--s-3) 10px 0;
    min-width: 12ch;
  }
  tbody tr:last-child th.path {
    border-bottom: 0;
  }
  .reasons {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .fold {
    border-bottom: 1px solid var(--line);
  }
  .sections {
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
    gap: var(--s-2);
  }
  .phrases li {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--s-2);
    padding: 2px var(--s-2);
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
    max-width: 100%;
  }
  .patterns {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
  }
  .patterns code {
    overflow-wrap: anywhere;
  }
  .empty {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-3) 0;
  }
  .link {
    border: 0;
    background: transparent;
    padding: 0;
    color: var(--ink);
    font-size: var(--t-meta);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  /* Under 600px each locked page is a label/value block. */
  @media (max-width: 599px) {
    table.stack thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
    }
    table.stack,
    table.stack tbody,
    table.stack tr,
    table.stack th,
    table.stack td {
      display: block;
    }
    table.stack tr {
      padding: var(--s-3) 0;
      border-bottom: 1px solid var(--line);
    }
    table.stack th.path,
    table.stack td {
      padding: 2px 0;
      border: 0;
    }
    table.stack td {
      display: grid;
      grid-template-columns: 56px minmax(0, 1fr);
      gap: var(--s-3);
    }
    table.stack td::before {
      content: attr(data-label);
      color: var(--text-2);
      font-size: var(--t-meta);
    }
    table.stack tbody tr:hover td {
      background: transparent;
    }
  }
</style>
