<script lang="ts">
  import { router } from "../router.svelte";
  import Button from "../ui/Button.svelte";
  import Modal from "../ui/Modal.svelte";
  import { workspace } from "../workspace.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();
</script>

<Modal bind:open title="Websites" width="460px" testid="workspace-picker">
  <ul>
    {#each workspace.list as site (site.id)}
      <li>
        <button type="button" class="site" aria-current={site.id === workspace.id || undefined} onclick={() => {
          open = false;
          workspace.select(site.id);
        }}>
          <span class="identity">
            <strong>{site.name}</strong>
            <span class="host">{site.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}</span>
          </span>
          {#if site.id === workspace.id}<span class="current">Current</span>{/if}
        </button>
      </li>
    {/each}
  </ul>
  {#snippet footer()}
    {#if workspace.current}
      <Button variant="ghost" onclick={() => {
        open = false;
        router.setQuery({ settings: "website", setup: null });
      }}>Website settings</Button>
    {/if}
    <Button onclick={() => {
      open = false;
      router.setQuery({ setup: "new" });
    }}>Add a website</Button>
  {/snippet}
</Modal>

<style>
  ul { list-style: none; padding: 0; margin: 0; }
  li + li { border-top: 1px solid var(--line); }
  .site { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: var(--s-3); text-align: left; min-height: 52px; padding: var(--s-2); background: transparent; border: 0; border-radius: var(--r-1); }
  .site:hover { background: var(--wash); }
  .identity { display: grid; min-width: 0; overflow-wrap: anywhere; }
  strong { font-weight: 600; }
  .host, .current { font-size: var(--t-meta); color: var(--text-2); }
</style>
