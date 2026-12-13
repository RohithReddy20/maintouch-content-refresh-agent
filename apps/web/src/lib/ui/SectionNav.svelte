<script lang="ts">
  import { router } from "$lib/router.svelte";

  type Section = { id: string; label: string; count?: string | null };
  let { active, links, label }: { active: string; links: Section[]; label: string } = $props();
</script>

<nav aria-label={label}>
  {#each links as entry (entry.id)}
    <a
      href={router.href(router.view, null, { section: entry.id, batch: router.view === "aeo" ? router.query.batch : null })}
      aria-current={active === entry.id ? "page" : undefined}
    >
      {entry.label}
      {#if entry.count}<span class="num">{entry.count}</span>{/if}
    </a>
  {/each}
</nav>

<style>
  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding-bottom: var(--s-2);
    border-bottom: 1px solid var(--line);
  }
  a {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 40px;
    padding: 4px var(--s-3);
    border-radius: var(--r-1);
    color: var(--text-2);
    font-weight: 550;
    text-decoration: none;
  }
  a:hover { color: var(--ink); background: var(--wash-strong); }
  a[aria-current] { color: var(--surface); background: var(--ink); }
  span { font-size: var(--t-meta); opacity: 0.93; }
  @media (max-width: 599px) {
    a { font-size: 0.8125rem; min-height: 42px; padding-inline: var(--s-2); }
  }
</style>
