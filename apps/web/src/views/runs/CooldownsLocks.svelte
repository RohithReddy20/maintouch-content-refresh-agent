<script lang="ts">
  import { dateTime, humanize, pathOf, plural, relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import type { RunsConsole } from "./runs-console.svelte";

  let { c }: { c: RunsConsole } = $props();

  const cd = $derived(c.cooldowns.data);
  // In-cooldown pages first (soonest eligible first), then recently published pages that are eligible again.
  const rows = $derived(
    [...(cd?.items ?? [])].sort(
      (a, b) =>
        Number(b.inCooldown) - Number(a.inCooldown) ||
        (a.inCooldown ? (a.cooldownEndsAt ?? "").localeCompare(b.cooldownEndsAt ?? "") : (b.lastPublishedAt ?? "").localeCompare(a.lastPublishedAt ?? "")),
    ),
  );
</script>

<Panel title="Cooldowns and run locks" subtitle="Why a page can't be refreshed right now.">
  <div class="split">
    <section aria-labelledby="cooldowns-h">
      <div class="sub-head">
        <h3 id="cooldowns-h">Publish cooldown</h3>
        {#if cd}<span class="muted small">{plural(cd.cooldownDays, "day")} after each publish</span>{/if}
      </div>
      {#if c.cooldowns.error && !cd}
        <ErrorNotice error={c.cooldowns.error} retry={c.cooldowns.load} />
      {:else if !cd}
        <Loading label="Loading cooldowns" lines={2} />
      {:else if rows.length === 0}
        <p class="empty small muted">
          No page has been published yet, so none is in cooldown. A page enters a {cd.cooldownDays}-day cooldown when a refresh
          publishes; a manual refresh of one page can override it.
        </p>
      {:else}
        <table class="data">
          <thead>
            <tr><th>Page</th><th>Last published</th><th>Eligible again</th><th>Status</th></tr>
          </thead>
          <tbody>
            {#each rows as p (p.pageId)}
              <tr>
                <td><code title={p.title ?? undefined}>{p.path ?? pathOf(p.url)}</code></td>
                <td class="num nowrap">{dateTime(p.lastPublishedAt)}</td>
                <td class="num nowrap">{p.inCooldown ? dateTime(p.cooldownEndsAt) : "Now"}</td>
                <td>
                  {#if p.inCooldown}
                    <Badge tone="warn">In cooldown, {plural(p.daysRemaining, "day")} left</Badge>
                  {:else}
                    <Badge tone="ok">Eligible</Badge>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="xsmall muted foot"><span class="num">{cd.active}</span> of {plural(rows.length, "published page")} in cooldown.</p>
      {/if}
      {#if cd && cd.overrides.length}
        <details>
          <summary class="small">Cooldown overrides <span class="num">({cd.overrides.length})</span></summary>
          <ul class="xsmall">
            {#each cd.overrides as o (o.runId)}
              <li>
                <code>{o.path}</code>, {humanize(o.state).toLowerCase()} {o.trigger} run
                <button type="button" class="linkish" onclick={() => c.selectRun(o.runId)}><span class="num">{o.runId.slice(0, 8)}</span></button>,
                {relTime(o.createdAt)}
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    </section>

    <section aria-labelledby="locks-h">
      <div class="sub-head">
        <h3 id="locks-h">Active run locks</h3>
        <span class="muted small">One live run per page</span>
      </div>
      {#if c.runs.error && !c.runs.data}
        <ErrorNotice error={c.runs.error} retry={c.runs.load} />
      {:else if !c.runs.data}
        <Loading label="Loading run locks" lines={2} />
      {:else if c.locks.length === 0}
        <p class="empty small muted">No page is locked by a run. Every page without a cooldown or content lock can be refreshed.</p>
      {:else}
        <table class="data">
          <thead>
            <tr><th>Page</th><th>Holding run</th><th>State</th><th>Since</th></tr>
          </thead>
          <tbody>
            {#each c.locks as r (r.id)}
              <tr>
                <td><code title={r.page.title ?? undefined}>{pathOf(r.page.url)}</code></td>
                <td><button type="button" class="linkish num" onclick={() => c.selectRun(r.id)}>{r.id.slice(0, 8)}</button></td>
                <td class="nowrap">
                  <Badge tone={r.state === "awaiting_approval" ? "warn" : "info"}>{humanize(r.state)}</Badge>
                  {#if r.state === "awaiting_approval"}<a class="xsmall" href={router.href("inbox", r.id)}>Review</a>{/if}
                </td>
                <td class="num nowrap" title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="xsmall muted foot">A run awaiting approval keeps its lock until it is published or rejected.</p>
      {/if}
    </section>
  </div>
</Panel>

<style>
  .split {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--s-6);
  }
  @media (max-width: 1100px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  section {
    min-width: 0;
    display: grid;
    align-content: start;
    gap: var(--s-2);
  }
  h3 {
    font-size: var(--t-md);
  }
  .sub-head {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  .nowrap {
    white-space: nowrap;
  }
  .empty {
    padding: var(--s-3) 0;
    max-width: 60ch;
  }
  .foot {
    margin-top: var(--s-1);
  }
  details summary {
    cursor: pointer;
    color: var(--act);
  }
  details ul {
    margin: var(--s-1) 0 0;
    padding-left: var(--s-5);
  }
  .linkish {
    border: 0;
    background: none;
    padding: 0;
    color: var(--act);
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
    cursor: pointer;
  }
</style>
