<script lang="ts">
  import { router, VIEW_LABELS, VIEWS } from "../router.svelte";
  import { workspace } from "../workspace.svelte";

  const HINTS: Record<(typeof VIEWS)[number], string> = {
    inbox: "Review and publish proposed edits",
    brand: "Site findings, rules, facts, settings",
    runs: "Health, queue, steps, costs",
    aeo: "AI answers and refresh priorities",
    evals: "Rounds, controls, regressions",
  };
  const awaiting = $derived(workspace.current?.runs.byState.awaiting_approval ?? 0);
</script>

<nav class="rail" aria-label="Views">
  <p class="brand">Refresh desk</p>
  <ul>
    {#each VIEWS as v (v)}
      <li>
        <a href={router.href(v)} class:on={router.view === v} aria-current={router.view === v ? "page" : undefined} data-testid="nav-{v}">
          <span class="label">
            {VIEW_LABELS[v]}
            {#if v === "inbox" && awaiting}<span class="num count">{awaiting}</span>{/if}
          </span>
          <span class="hint">{HINTS[v]}</span>
        </a>
      </li>
    {/each}
  </ul>
</nav>

<style>
  .rail {
    width: var(--rail-w);
    flex-shrink: 0;
    border-right: 1px solid var(--hair);
    background: var(--canvas);
    padding: var(--s-4) var(--s-3);
    display: flex;
    flex-direction: column;
    gap: var(--s-4);
  }
  .brand {
    font-family: var(--font-display);
    font-size: var(--t-lg);
    font-weight: 600;
    padding: 0 var(--s-2);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  a {
    display: grid;
    gap: 1px;
    padding: var(--s-2);
    border-radius: var(--r-sm);
    text-decoration: none;
    color: var(--ink);
    border-left: 2px solid transparent;
  }
  a:hover {
    background: var(--wash);
  }
  a.on {
    background: var(--card);
    border-left-color: var(--act);
    box-shadow: inset 0 0 0 1px var(--hair);
  }
  .label {
    display: flex;
    justify-content: space-between;
    font-weight: 500;
  }
  .hint {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .count {
    color: var(--act);
  }
  @media (max-width: 900px) {
    .rail {
      width: 100%;
      flex-direction: row;
      align-items: center;
      gap: var(--s-3);
      padding: var(--s-2) var(--s-3);
      border-right: 0;
      border-bottom: 1px solid var(--hair);
      overflow-x: auto;
    }
    .brand {
      flex-shrink: 0;
      padding: 0;
    }
    ul {
      display: flex;
      gap: var(--s-1);
    }
    a {
      white-space: nowrap;
      border-left: 0;
      border-bottom: 2px solid transparent;
    }
    a.on {
      border-bottom-color: var(--act);
    }
    .hint {
      display: none;
    }
    .label {
      gap: var(--s-2);
    }
  }
</style>
