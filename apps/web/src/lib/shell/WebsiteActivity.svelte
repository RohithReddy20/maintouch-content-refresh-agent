<script lang="ts">
  import { untrack } from "svelte";
  import { changeWebsiteActivity, errorMessage, type WorkspaceDetail } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { workspace } from "$lib/workspace.svelte";

  let { site, archive }: { site: WorkspaceDetail; archive: boolean } = $props();
  const initial = untrack(() => site);
  let open = $state(true);
  let saving = $state(false);
  let error = $state("");
  const changed = $derived(site.id !== initial.id || site.activityVersion !== initial.activityVersion || archive === !!site.archivedAt);
  function cancel() { router.setQuery({ settings: null }); }
  async function confirm() {
    if (saving || changed) return;
    saving = true;
    try {
      const result = await changeWebsiteActivity(initial.id, archive, initial.activityVersion ?? 0);
      if (workspace.id === initial.id) router.go("inbox", null, { ws: initial.id });
      await workspace.reload();
      toast.push({
        tone: "ok", title: archive ? "Website archived" : "Website restored",
        body: archive ? (result.schedulePending ? "New work is blocked. Queue settings will update when the worker restarts." : initial.name)
          : "Automatic refreshes and daily search sync are off.",
      });
    } catch (err) {
      error = errorMessage(err);
      await workspace.reload();
    } finally { saving = false; }
  }
</script>

<Modal title={archive ? "Archive this website?" : "Restore this website?"} width="500px" bind:open onclose={cancel} testid="website-activity">
  <div class="content">
    <p class="name"><strong>{initial.name}</strong><br />{initial.siteUrl}</p>
    {#if archive}
      <p>We’ll stop weekly refreshes and daily Search Console syncs. You can read past reviews, but new work and delivery will be blocked.</p>
      <p>Pages, reviews, settings and saved connections stay on this computer. Nothing is deleted. You can restore this website from the website picker.</p>
    {:else}
      <p>Your pages, saved connections and review history will be available again. Any waiting edits stay in the inbox.</p>
      <p>Weekly refreshes and daily Search Console syncs will stay off until you turn them back on.</p>
    {/if}
    {#if changed}<p role="alert" class="bad-text">The website status changed. Close this window to check the latest status.</p>
    {:else if error}<p role="alert" class="bad-text">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={cancel}>Cancel</Button>
    <Button variant={archive ? "danger" : "primary"} busy={saving} disabled={changed} onclick={confirm} data-testid="activity-confirm">
      {archive ? "Archive website" : "Restore website"}
    </Button>
  {/snippet}
</Modal>

<style>
  .content { display: grid; gap: var(--s-3); line-height: 1.55; overflow-wrap: anywhere; }
  .name { color: var(--text-2); }
  strong { color: var(--ink); font-size: var(--t-read); }
</style>
