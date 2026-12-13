<script lang="ts">
  import { changeLock, getPage, listPages, type BrandProfileRecord } from "$lib/api";
  import { resource } from "$lib/resource.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";

  let { workspaceId, profile, onchanged }: {
    workspaceId: string; profile: BrandProfileRecord; onchanged: () => void;
  } = $props();
  let open = $state(false);
  let query = $state("");
  let selected = $state("");
  let anchor = $state("");
  let reason = $state("");
  let busy = $state(false);
  let error = $state<unknown>(null);
  let result = $state("");
  let offset = $state(0);
  const limit = 40;
  const pages = resource(signal => listPages(workspaceId, { q: query.trim() || undefined, offset, limit }, signal));
  const detail = resource(signal => getPage(workspaceId, selected, signal));
  const page = $derived(detail.data?.page.id === selected && !detail.loading && !detail.error ? detail.data : null);
  const protectedBySite = $derived(page && (page.locks.pageFlag || (anchor && page.page.lockedSections.includes(anchor))));
  const path = $derived(page?.page.path ?? "");
  const isLocked = $derived(anchor ? profile.profile.lockedSections.some(s => s.path === path && s.anchor === anchor)
    : profile.profile.lockedPages.includes(path));
  const target = $derived(path + (anchor ? "#" + anchor : ""));

  function reset() {
    anchor = "";
    reason = "";
    error = null;
    result = "";
  }
  $effect(() => {
    if (!open) return;
    void query;
    void offset;
    const timer = setTimeout(pages.load, 180);
    return () => { clearTimeout(timer); pages.abort(); };
  });
  $effect(() => {
    // A different tab may have inverted the action. Require a new explanation.
    void profile.id;
    reason = "";
    if (open && selected) void detail.load();
    return () => detail.abort();
  });
  async function save() {
    if (!page || (page.locks.locked && anchor) || protectedBySite || !reason.trim() || busy) return;
    busy = true;
    error = null;
    result = "";
    const locked = !isLocked;
    const label = target;
    try {
      const saved = await changeLock(workspaceId, { pageId: selected, contentHash: page.page.contentHash,
        anchor: anchor || null, profileId: profile.id, locked, reason: reason.trim() });
      reason = "";
      result = `${locked ? "Locked" : "Unlocked"} ${label} in profile v${saved.version}.`;
      onchanged();
    } catch (err) {
      error = err;
    } finally {
      busy = false;
    }
  }
</script>

<details bind:open>
  <summary>Manage page and section locks</summary>
  <p>Choose a page to protect or release. Each change creates a profile version. Automatic locks stay in place.</p>
  <form onsubmit={event => { event.preventDefault(); void save(); }}>
    <label>Find an imported page
      <input type="search" maxlength="200" placeholder="Title or path" bind:value={query} disabled={busy}
        oninput={() => { selected = ""; offset = 0; reset(); }} />
    </label>
    {#if pages.error}
      <ErrorNotice error={pages.error} retry={pages.load} />
    {:else if pages.data}
      <label>Page
        <select bind:value={selected} onchange={reset} disabled={busy || pages.loading || !pages.data.items.length}>
          <option value="">{pages.data.items.length ? "Choose a page" : "No matching pages"}</option>
          {#each pages.data.items as p (p.id)}
            <option value={p.id}>{p.path} {p.title}</option>
          {/each}
        </select>
      </label>
      {#if pages.data.total > limit}
        <div class="pager">
          <Button size="sm" disabled={busy || !offset} onclick={() => { offset -= limit; selected = ""; reset(); }}>Previous</Button>
          <span>{offset + 1}–{offset + pages.data.items.length} of {pages.data.total}</span>
          <Button size="sm" disabled={busy || offset + limit >= pages.data.total} onclick={() => { offset += limit; selected = ""; reset(); }}>Next</Button>
        </div>
      {/if}
    {/if}
    {#if selected && detail.error}
      <ErrorNotice error={detail.error} retry={detail.load} />
    {:else if selected && page}
      {#if !page.locks.locked}
        <label>Scope
          <select bind:value={anchor} disabled={busy} onchange={() => { reason = ""; error = null; result = ""; }}>
            <option value="">Entire page</option>
            {#each page.sections.filter(s => s.anchor) as section}
              <option value={section.anchor}>{section.heading || section.anchor}{section.locked ? " · Locked" : ""}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if page.locks.locked && anchor}
        <p>The page is now locked. <Button size="sm" onclick={reset}>Review page lock</Button></p>
      {:else if protectedBySite}
        <p>Automatic protection applies to <strong>{target}</strong>. You can’t remove it here.</p>
      {:else}
        <p class="target"><strong>{target}</strong><br />{isLocked
          ? "Unlocking allows future edits here. Other section locks still apply."
          : "New edits to this content will be blocked. Pending edits must pass this lock before delivery."}</p>
        <label>Reason for this change
          <input required maxlength="300" disabled={busy} bind:value={reason} placeholder="Saved in the version history" />
        </label>
        <div><Button type="submit" variant={isLocked ? "secondary" : "primary"} {busy} disabled={!reason.trim()}>
          {isLocked ? "Unlock" : "Lock"} {anchor ? "section" : "page"}
        </Button></div>
      {/if}
    {/if}
    {#if result}<p role="status">{result}</p>{/if}
    {#if error}<ErrorNotice {error} retry={onchanged} />{/if}
  </form>
</details>

<style>
  details { padding: var(--s-4); border: 1px solid var(--line-strong); border-radius: var(--r-2); background: var(--surface); }
  summary { font-weight: 550; cursor: pointer; }
  details > p { margin-top: var(--s-2); }
  p { color: var(--text-2); line-height: var(--lh-read); overflow-wrap: anywhere; }
  form, label { display: grid; gap: var(--s-2); min-width: 0; }
  form { margin-top: var(--s-4); max-width: 40rem; gap: var(--s-3); grid-template-columns: minmax(0,1fr); }
  .target { border-left: 2px solid var(--signal); padding-left: var(--s-3); }
  strong { color: var(--ink); }
  input, select { width: 100%; min-width: 0; min-height: 44px; }
  .pager { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
</style>
