<script lang="ts">
  import type { FactCategory } from "@maintouch/shared";
  import { searchFacts } from "$lib/api";
  import { int } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { factCategoryLabel, highlightSegments } from "./brand-format";
  import Quote from "./Quote.svelte";
  import Section from "./Section.svelte";
  import type { Brand, Fact } from "./types";

  let { workspaceId, summary }: { workspaceId: string; summary: Brand["facts"] | null } = $props();

  const PAGE = 25;
  const DEBOUNCE_MS = 250;

  let input = $state("");
  let q = $state("");
  let category = $state<FactCategory | "">("");

  // Debounce typing into `q`; the fetch below follows `q` and `category`.
  $effect(() => {
    const next = input.trim();
    const t = setTimeout(() => (q = next), DEBOUNCE_MS);
    return () => clearTimeout(t);
  });

  const first = resource((signal) =>
    searchFacts(workspaceId, { q: q || undefined, category: category || undefined, limit: PAGE, offset: 0 }, signal),
  );

  let more = $state<Fact[]>([]);
  let moreLoading = $state(false);
  let moreError = $state<unknown>(null);
  let moreController: AbortController | null = null;

  $effect(() => {
    first.load();
    moreController?.abort();
    more = [];
    moreError = null;
    moreLoading = false;
  });

  const items = $derived([...(first.data?.items ?? []), ...more]);
  const total = $derived(first.data?.total ?? 0);
  const filtered = $derived(!!(first.data && (q || category)));

  const categories = $derived(
    Object.entries(summary?.byCategory ?? {})
      .filter((e): e is [string, number] => typeof e[1] === "number")
      .sort((a, b) => b[1] - a[1]),
  );

  async function loadMore() {
    moreController?.abort();
    const controller = new AbortController();
    moreController = controller;
    moreLoading = true;
    moreError = null;
    try {
      const res = await searchFacts(
        workspaceId,
        { q: q || undefined, category: category || undefined, limit: PAGE, offset: items.length },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      more = [...more, ...res.items];
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      moreError = err;
    } finally {
      if (moreController === controller) moreLoading = false;
    }
  }

  function clear() {
    input = "";
    q = "";
    category = "";
  }
</script>

<Section
  id="facts"
  title="Brand fact store"
  lede="Statements the agent may cite, each quoted word for word from a page on the site. A claim in a draft is grounded only if it matches one of these."
>
  {#snippet aside()}
    {#if summary}
      <p class="small muted">
        <span class="num">{int(summary.total)}</span> facts, <span class="num">{int(summary.verifiedVerbatim)}</span> verified verbatim
      </p>
    {/if}
  {/snippet}

  <div class="controls" role="search">
    <div class="field grow">
      <label for="fact-search">Search statements</label>
      <input
        id="fact-search"
        type="search"
        data-testid="fact-search"
        placeholder="For example: integration, pricing, GovDash"
        maxlength="200"
        autocomplete="off"
        bind:value={input}
      />
    </div>
    <div class="field">
      <label for="fact-category">Category</label>
      <select id="fact-category" bind:value={category}>
        <option value="">All categories{summary ? ` (${int(summary.total)})` : ""}</option>
        {#each categories as [c, n] (c)}
          <option value={c}>{factCategoryLabel(c)} ({int(n)})</option>
        {/each}
      </select>
    </div>
  </div>

  <div aria-live="polite" class="status small muted">
    {#if first.data}
      {#if filtered}
        <span class="num">{int(total)}</span> {total === 1 ? "fact matches" : "facts match"}{q ? ` “${q}”` : ""}{category
          ? ` in ${factCategoryLabel(category).toLowerCase()}`
          : ""}.
      {:else}
        Showing <span class="num">{int(items.length)}</span> of <span class="num">{int(total)}</span> facts.
      {/if}
      {#if first.loading}<span> Updating…</span>{/if}
    {/if}
  </div>

  {#if first.pending}
    <Loading label="Loading facts" lines={4} />
  {:else if first.error && !first.data}
    <ErrorNotice error={first.error} retry={first.load} />
  {:else if first.data}
    {#if items.length === 0}
      {#if filtered}
        <EmptyState title="No facts match">
          Try a shorter phrase or another category. <button type="button" class="link" onclick={clear}>Clear the search</button>
        </EmptyState>
      {:else}
        <EmptyState title="The fact store is empty">Run a crawl and brand extraction (<code>pnpm m1:run</code>) to fill it.</EmptyState>
      {/if}
    {:else}
      <ul class="facts" aria-busy={first.loading}>
        {#each items as f (f.id)}
          <li data-testid="fact-item" data-fact-id={f.id}>
            <p class="statement">
              {#each highlightSegments(f.statement, q ? [q] : []) as seg, i (i)}{#if seg.mark}<mark>{seg.text}</mark>{:else}{seg.text}{/if}{/each}
            </p>
            <Quote cite={f.sourceUrl}>
              {f.evidenceSnippet}
              {#snippet meta()}
                <Badge tone="neutral">{factCategoryLabel(f.category)}</Badge>
                {#if f.verifiedVerbatim}
                  <Badge tone="ok">Verbatim on the page</Badge>
                {:else}
                  <Badge tone="warn">Not found verbatim</Badge>
                {/if}
                <span>Confidence <span class="num">{f.confidence.toFixed(2)}</span></span>
              {/snippet}
            </Quote>
          </li>
        {/each}
      </ul>
      {#if moreError}<ErrorNotice error={moreError} retry={loadMore} />{/if}
      {#if items.length < total}
        <div class="more">
          <Button onclick={loadMore} busy={moreLoading}>Load {int(Math.min(PAGE, total - items.length))} more</Button>
          <span class="small muted"><span class="num">{int(total - items.length)}</span> not shown yet</span>
        </div>
      {/if}
    {/if}
  {/if}
</Section>

<style>
  .controls {
    display: flex;
    gap: var(--s-3);
    align-items: flex-end;
    flex-wrap: wrap;
  }
  .field {
    display: grid;
    gap: 4px;
  }
  .field.grow {
    flex: 1 1 320px;
    max-width: 560px;
  }
  label {
    font-size: var(--t-sm);
    font-weight: 500;
  }
  .status {
    margin-top: calc(-1 * var(--s-3));
    min-height: 1.2em;
  }
  .facts {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--hair);
  }
  .facts li {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--hair);
  }
  .statement {
    font-weight: 500;
  }
  mark {
    background: var(--act-tint);
    color: inherit;
    border-radius: 2px;
  }
  .more {
    display: flex;
    gap: var(--s-3);
    align-items: center;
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
    font-size: inherit;
  }
</style>
