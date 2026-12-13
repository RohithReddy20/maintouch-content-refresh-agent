<script lang="ts">
  import { MediaQuery } from "svelte/reactivity";
  import { listRuns, type WorkspaceDetail } from "$lib/api";
  import { dateTime, humanize, plural } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import ReviewWorkspace from "./inbox/ReviewWorkspace.svelte";
  import { decisionLoad } from "./inbox/logic";

  let { site }: { site: WorkspaceDetail } = $props();
  const pageSize = 12;
  const narrow = new MediaQuery("(max-width: 899px)");
  const offset = $derived(Math.max(0, Math.min(100000, Number.parseInt(router.query.offset ?? "0", 10) || 0)));
  const id = $derived(router.view === "inbox" && router.id ? router.id : null);
  const history = resource(signal => listRuns(site.id, { offset, limit: pageSize }, signal));
  $effect(() => { history.load(); });
  const back = $derived(router.href("inbox", null, { ws: site.id, offset: offset ? String(offset) : null }));
</script>

<div class="archive" data-testid="archived-website">
  <div class="banner">
    <div>
      <p class="tag">Archived · Read only</p>
      <h1 class="display">{site.name}</h1>
      {#if site.name !== site.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
        <p class="muted">{site.siteUrl}</p>
      {/if}
    </div>
    <Button onclick={() => router.setQuery({ settings: "restore" })} aria-haspopup="dialog" data-testid="restore-open">Restore website</Button>
  </div>
  {#if id}
    <a class="back" href={back}>← Review history</a>
    {#key id}
      <ReviewWorkspace runId={id} listed={!!history.data?.items.some(r => r.id === id)}
        narrow={narrow.current} readOnly onchanged={history.load} />
    {/key}
  {:else}
    <p class="status">Weekly refreshes and daily search syncs are off. Restore the website to resume editing.</p>
    <div class="summary">
      <h2>Review history</h2>
      <span class="muted">{plural(site.pages.total, "page")} · {plural(site.runs.total, "run")}</span>
    </div>
    {#if history.error}
      <ErrorNotice error={history.error} retry={history.load} />
    {:else if history.pending}
      <Loading label="Loading saved reviews" />
    {:else if history.data}
      {#if history.data.items.length}
        <ul>
          {#each history.data.items as item (item.id)}
            <li>
              <a href={router.href("inbox", item.id, { ws: site.id, offset: offset ? String(offset) : null })}>
                <div><strong>{item.page.title || item.page.path}</strong>
                  <p class="muted">{dateTime(item.createdAt)} · {item.state === "awaiting_approval" ? "Waiting for review" : item.state === "no_changes" ? "No edit proposed" : item.delivery ? decisionLoad(item) : humanize(item.state)}</p>
                </div>
                <span aria-hidden="true">→</span>
              </a>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">{offset ? "No more saved reviews." : "No refreshes have run for this website."}</p>
      {/if}
      {#if offset || history.data.total > pageSize}
        <div class="pager">
          <Button disabled={!offset || history.loading} onclick={() => router.setQuery({ offset: String(Math.max(0, offset - pageSize)) })}>Previous</Button>
          <Button disabled={offset + pageSize >= history.data.total || history.loading} onclick={() => router.setQuery({ offset: String(offset + pageSize) })}>Next</Button>
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .archive { max-width: 920px; margin: 0 auto; padding: clamp(16px, 5vw, 52px); overflow-wrap: anywhere; }
  .banner, .summary, .pager, li a { display: flex; align-items: center; justify-content: space-between; gap: var(--s-3); flex-wrap: wrap; }
  .banner { padding-bottom: var(--s-5); border-bottom: 1px solid var(--line-strong); }
  .banner > div { min-width: 0; }
  .banner h1 { font-size: clamp(1.5rem, 7vw, var(--t-display)); line-height: 1.14; margin-block: var(--s-2); }
  .tag { display: flex; gap: var(--s-2); align-items: center; color: var(--text-2); font-weight: 600; }
  .tag::before { content: ""; width: 8px; height: 8px; border: 1px solid currentColor; }
  .status { margin-block: var(--s-4) var(--s-7); }
  .summary, .pager { margin-block: var(--s-3); }
  .back { display: inline-flex; align-items: center; min-height: 44px; }
  .empty { padding-block: var(--s-5); }
  ul { list-style: none; padding: 0; margin: 0; border: 1px solid var(--line); background: var(--surface); border-radius: var(--r-2); }
  li a { padding: var(--s-4); text-decoration: none; flex-wrap: nowrap; }
  li a:hover { background: var(--wash); }
  li + li { border-top: 1px solid var(--line); }
  li p { margin-top: var(--s-1); font-size: var(--t-meta); }
</style>
