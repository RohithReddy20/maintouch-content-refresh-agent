<script lang="ts">
  import { dateTime, humanize, pathOf, plural, relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { runStateTone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const cd = $derived(c.cooldowns.data);
  // Show active cooldowns first, then eligible pages ordered by their most recent assessment or publication.
  const rows = $derived(
    [...(cd?.items ?? [])].sort(
      (a, b) =>
        Number(b.inCooldown) - Number(a.inCooldown) ||
        (a.inCooldown ? (a.cooldownEndsAt ?? "").localeCompare(b.cooldownEndsAt ?? "") : (b.cooldownEndsAt ?? "").localeCompare(a.cooldownEndsAt ?? "")),
    ),
  );
  const stateWord = (s: string) => (s === "awaiting_approval" ? "Awaiting approval" : humanize(s));
</script>

<section class="r-section" aria-labelledby="{uid}-h">
  <header class="r-head">
    <h2 id="{uid}-h">Why a page can't be refreshed</h2>
    <p class="r-sub">The guard skips pages in cooldown or held by an active run.</p>
  </header>

  <div class="r-surface">
    <section class="part" aria-labelledby="{uid}-locks">
      <h3 id="{uid}-locks">Run locks <span class="r-note">one live run per page</span></h3>
      {#if c.runs.error && !c.runs.data}
        <ErrorNotice error={c.runs.error} retry={c.runs.load} />
      {:else if !c.runs.data}
        <Loading label="Loading run locks" lines={2} />
      {:else if c.locks.length === 0}
        <p class="empty">No active run holds a page in this website.</p>
      {:else}
        <table class="data stack">
          <thead>
            <tr><th>Page</th><th>Holding run</th><th>Since</th></tr>
          </thead>
          <tbody>
            {#each c.locks as r (r.id)}
              <tr>
                <td class="lead"><span class="pth" title={r.page.title ?? undefined}>{pathOf(r.page.url)}</span></td>
                <td data-label="Holding run">
                  <span class="cell">
                    <span class="r-state"><StatusMark tone={runStateTone(r.state)} />{stateWord(r.state)}</span>
                    <span class="links">
                      <button type="button" class="linkish" onclick={() => c.selectRun(r.id)}>Steps</button>
                      {#if r.state === "awaiting_approval"}<a href={router.href("inbox", r.id)}>Review</a>{/if}
                    </span>
                  </span>
                </td>
                <td class="num nowrap" data-label="Since" title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="r-note foot">A run awaiting approval keeps its lock until it is published or rejected.</p>
      {/if}
    </section>

    <section class="part" aria-labelledby="{uid}-cool">
      <h3 id="{uid}-cool">Refresh cooldown {#if cd}<span class="r-note">{plural(cd.cooldownDays, "day")} after publication or a no-change assessment</span>{/if}</h3>
      {#if c.cooldowns.error && !cd}
        <ErrorNotice error={c.cooldowns.error} retry={c.cooldowns.load} />
      {:else if !cd}
        <Loading label="Loading cooldowns" lines={2} />
      {:else if rows.length === 0}
        <p class="empty">
          No pages have a recorded cooldown. A publication or a no-change assessment starts a {cd.cooldownDays}-day cooldown.
          You can override it when refreshing a specific page.
        </p>
      {:else}
        <table class="data stack">
          <thead>
            <tr><th>Page</th><th>Status</th><th>Cooldown started</th><th>Eligible again</th></tr>
          </thead>
          <tbody>
            {#each rows as p (p.pageId)}
              <tr>
                <td class="lead"><span class="pth" title={p.title ?? undefined}>{p.path ?? pathOf(p.url)}</span></td>
                <td data-label="Status">
                  {#if p.inCooldown}
                    <span class="r-state"><StatusMark tone="review" />In cooldown, {plural(p.daysRemaining, "day")} left</span>
                  {:else}
                    <span class="r-state"><StatusMark tone="ok" />Eligible</span>
                  {/if}
                </td>
                <td data-label="Cooldown started">
                  {#if p.lastNoChangeAt && (!p.lastPublishedAt || p.lastNoChangeAt > p.lastPublishedAt)}
                    No edit proposed <span class="num">{dateTime(p.lastNoChangeAt)}</span>
                  {:else}
                    Published <span class="num">{dateTime(p.lastPublishedAt)}</span>
                  {/if}
                </td>
                <td class="num nowrap" data-label="Eligible again">{p.inCooldown ? dateTime(p.cooldownEndsAt) : "Now"}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="r-note foot">{cd.active} of {plural(rows.length, "page")} in cooldown.</p>
      {/if}
      {#if cd && cd.overrides.length}
        <div class="fold">
          <Disclosure title="Cooldown overrides">
            {#snippet summary()}{cd.overrides.length}{/snippet}
            <ul class="overrides">
              {#each cd.overrides as o (o.runId)}
                <li>
                  {o.path}, {humanize(o.state).toLowerCase()} {o.trigger} run, {relTime(o.createdAt)}.
                  <button type="button" class="linkish" onclick={() => c.selectRun(o.runId)}>Open its steps</button>
                </li>
              {/each}
            </ul>
          </Disclosure>
        </div>
      {/if}
    </section>
  </div>
</section>

<style>
  .part {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
    padding: var(--s-4) 0;
  }
  .part + .part {
    border-top: 1px solid var(--line);
  }
  .part > h3,
  .part > .empty,
  .part > .foot,
  .part > .fold,
  .part > :global(.loading),
  .part > :global(.error) {
    margin-left: var(--s-4);
    margin-right: var(--s-4);
  }
  h3 {
    font-size: var(--t-ui);
  }
  h3 .r-note {
    font-weight: 400;
    margin-left: var(--s-2);
  }
  .empty {
    color: var(--text-2);
    max-width: var(--measure);
  }
  .cell {
    display: grid;
    justify-items: start;
    gap: 2px;
  }
  .links {
    display: inline-flex;
    gap: var(--s-3);
    font-size: var(--t-meta);
  }
  .nowrap {
    white-space: nowrap;
  }
  .pth {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  table :global(th:first-child),
  table :global(td:first-child) {
    padding-left: var(--s-4);
  }
  .overrides {
    margin: 0;
    padding-left: var(--s-5);
    display: grid;
    gap: var(--s-1);
  }
  @media (max-width: 599px) {
    table :global(td:first-child) {
      padding-left: 0;
    }
  }
</style>
