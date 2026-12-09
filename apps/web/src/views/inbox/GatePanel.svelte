<script lang="ts">
  import { plural } from "$lib/format";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import type { GateSummary } from "./logic";

  /**
   * The run's gate, blockers first, each naming the edits it's about with a jump link; what passed folds into one
   * line (research-products.md "premium #6"). The bulk-approve override lives here, next to the reasons it overrides.
   */
  let {
    gate,
    blockedPending,
    canReview,
    override = $bindable(false),
    onjump,
  }: {
    gate: GateSummary;
    /** Undecided edits the gate blocks (what an override would add to bulk approve). */
    blockedPending: number;
    canReview: boolean;
    override?: boolean;
    onjump: (position: number) => void;
  } = $props();

  const uid = $props.id();
  let showPassed = $state(false);
  const blockedOpen = $derived(gate.open - gate.canShip);
</script>

{#snippet edits(list: number[])}
  {list.length === 1 ? "edit " : "edits "}{#each list as n, i (n)}{#if i > 0}{i === list.length - 1 ? " and " : ", "}{/if}<button
      type="button"
      class="jump num"
      aria-label="Go to edit {n}"
      onclick={() => onjump(n)}>{n}</button
    >{/each}
{/snippet}

<section class="gate" aria-labelledby="{uid}-h" data-testid="run-gate">
  <div class="head">
    <h2 id="{uid}-h">
      {#if gate.open === 0}
        Every edit is rejected
      {:else if gate.canShip === gate.open}
        {gate.open === 1 ? "The edit can ship" : `All ${gate.open} edits can ship`}
      {:else}
        <span class="num">{gate.canShip} of {gate.open}</span> edits can ship<span class="sub">, {blockedOpen} blocked</span>
      {/if}
    </h2>
    {#if gate.passed.length}
      <button type="button" class="passed" aria-expanded={showPassed} aria-controls="{uid}-passed" onclick={() => (showPassed = !showPassed)}>
        <span class="px ok" aria-hidden="true"></span>{plural(gate.passed.length, "check")} passed
      </button>
    {/if}
  </div>

  {#if showPassed}
    <ul id="{uid}-passed" class="passed-list">
      {#each gate.passed as p (p)}<li><span class="px ok" aria-hidden="true"></span>{p}</li>{/each}
    </ul>
  {/if}

  {#if gate.rows.length}
    <ul class="rows">
      {#each gate.rows as row (row.key)}
        <li class={row.tone}>
          {#if row.key === "claims"}
            <PixelStrip
              size="sm"
              max={40}
              counts={{ ok: gate.claims.verified, review: gate.claims.needs_review, bad: gate.claims.ungrounded }}
              label="{gate.claims.verified} verified, {gate.claims.needs_review} need review, {gate.claims.ungrounded} ungrounded"
            />
          {:else}
            <span class="px {row.tone}" aria-hidden="true"></span>
          {/if}
          <p>
            <span class="visually-hidden">{row.tone === "bad" ? "Blocker: " : row.tone === "review" ? "Needs a look: " : ""}</span>{#each row.parts as part, i (i)}{#if i > 0}; {/if}{part.text}{#if part.edits.length}{" "}{@render edits(part.edits)}{/if}{/each}.
          </p>
        </li>
      {/each}
    </ul>
  {/if}

  {#if canReview && blockedPending > 0}
    <div class="override">
      <label>
        <input type="checkbox" bind:checked={override} data-testid="bulk-override" aria-describedby="{uid}-ovr" />
        Override the gate in bulk approve
      </label>
      <p id="{uid}-ovr" class:on={override}>
        {#if override}
          Bulk approve will also approve {plural(blockedPending, "blocked edit")}. Use it only when you've read why they're blocked and disagree.
        {:else}
          Bulk approve skips the {plural(blockedPending, "blocked edit")}.
        {/if}
      </p>
    </div>
  {/if}
</section>

<style>
  .gate {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--s-1) var(--s-4);
  }
  h2 {
    font-size: var(--t-read);
    line-height: var(--lh-ui);
  }
  .sub {
    font-weight: 500;
    color: var(--bad);
  }
  .passed {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 0 var(--s-1);
    border: 0;
    border-radius: var(--r-1);
    background: none;
    color: var(--ok);
    font-size: var(--t-meta);
    font-weight: 500;
    text-decoration: underline;
    text-decoration-color: var(--ok-line);
    text-underline-offset: 3px;
  }
  @media (hover: hover) and (pointer: fine) {
    .passed:hover {
      text-decoration-color: currentColor;
    }
  }
  @media (pointer: coarse) {
    .passed {
      min-height: 44px;
    }
  }
  .rows,
  .passed-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .rows li {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 2px var(--s-2);
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
  }
  .rows li > p {
    flex: 1 1 18rem;
    min-width: 0;
    max-width: var(--measure);
  }
  .rows :global(.strip) {
    align-self: center;
  }
  .bad > p {
    color: var(--bad);
  }
  .review > p {
    color: var(--review);
  }
  .ok > p {
    color: var(--ok);
  }
  .passed-list {
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 200px), 1fr));
    padding: var(--s-2) var(--s-3);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
  }
  .passed-list li {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .px {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: var(--r-px);
    transform: translateY(1px);
  }
  .passed-list .px,
  .passed .px {
    width: 8px;
    height: 8px;
    transform: none;
  }
  .px.ok {
    background: var(--ok-fill);
  }
  .px.bad {
    background: var(--bad-fill);
  }
  .px.review {
    box-shadow: inset 0 0 0 2px var(--review-ring);
  }
  .jump {
    display: inline;
    min-width: 0;
    padding: 0 2px;
    border: 0;
    border-radius: var(--r-1);
    background: none;
    color: inherit;
    font-weight: 600;
    text-decoration: underline;
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
  }
  @media (hover: hover) and (pointer: fine) {
    .jump:hover {
      background: var(--wash);
    }
  }
  .override {
    display: grid;
    gap: 2px;
    padding-top: var(--s-2);
    border-top: 1px solid var(--line);
  }
  .override label {
    display: inline-flex;
    align-items: center;
    gap: var(--s-2);
    width: fit-content;
    min-height: 32px;
    font-weight: 500;
    cursor: pointer;
  }
  @media (pointer: coarse) {
    .override label {
      min-height: 44px;
    }
  }
  .override input {
    margin: 0;
  }
  .override p {
    font-size: var(--t-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .override p.on {
    color: var(--review);
  }
</style>
