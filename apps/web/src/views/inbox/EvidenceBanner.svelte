<script lang="ts">
  import type { RunDetail } from "$lib/api";
  import { int, pathOf, pct, plural, relTime } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { workspace } from "$lib/workspace.svelte";

  /** Why this page was picked: the run's priority breakdown, the drafter's summary and its cluster conflicts. */
  let { detail }: { detail: RunDetail } = $props();

  const b = $derived(detail.priority.breakdown);
  const gscLive = $derived(workspace.current?.gscMode === "live_oauth");
  const gscLabel = $derived(workspace.current?.gscModeLabel ?? null);
  const conflicts = $derived(detail.draft.cannibalization.targetQueryConflicts);
  const blocking = $derived(conflicts.filter((c) => c.severity === "block"));
  const warnings = $derived(conflicts.filter((c) => c.severity === "warn"));

  const fmt = (n: number) => n.toFixed(2);
  const signals = $derived(
    b
      ? [
          { key: "decay", label: "Search decay", value: b.gscDecay, hint: "The larger of click decay and position-adjusted CTR drop, 0 to 1" },
          { key: "striking", label: "Striking distance", value: b.strikingDistance, hint: "Queries averaging position 8 to 20 with real impressions, 0 to 1" },
          { key: "aeo", label: "AEO gap", value: b.aeoGap, hint: "Best prompt relevance times the share of AI answers that miss the brand, 0 to 1" },
          { key: "stale", label: "Staleness", value: b.staleness, hint: "Age since the last modification, plus a bump for an outdated year in the title, 0 to 1" },
        ]
      : [],
  );
</script>

<section class="evidence" aria-labelledby="evidence-h" data-testid="evidence">
  <header>
    <h2 id="evidence-h">Why this page</h2>
    {#if gscLabel}
      <Badge tone={gscLive ? "ok" : "warn"} title="Where the search numbers come from">Search data: {gscLabel}</Badge>
    {/if}
    {#if detail.priority.score !== null}
      <span class="small muted">Priority <span class="num ink">{fmt(detail.priority.score)}</span></span>
    {/if}
  </header>

  {#if detail.draft.summary}
    <p class="summary">{detail.draft.summary}</p>
  {/if}

  {#if b}
    <dl class="scores">
      {#each signals as s (s.key)}
        <div title={s.hint}>
          <dt>{s.label}</dt>
          <dd>
            <span class="num">{fmt(s.value)}</span>
            <span class="meter" aria-hidden="true"><span style:width="{Math.round(Math.min(1, Math.max(0, s.value)) * 100)}%"></span></span>
          </dd>
        </div>
      {/each}
    </dl>

    <div class="lists">
      <div>
        <h3>Striking-distance queries</h3>
        {#if b.strikingQueries.length}
          <table class="data compact">
            <thead><tr><th>Query</th><th class="r">Position</th><th class="r">Impressions</th></tr></thead>
            <tbody>
              {#each b.strikingQueries.slice(0, 4) as q (q.query)}
                <tr><td>{q.query}</td><td class="r num">{q.position.toFixed(1)}</td><td class="r num">{int(q.impressions)}</td></tr>
              {/each}
            </tbody>
          </table>
          {#if b.strikingQueries.length > 4}<p class="xsmall faint">and {plural(b.strikingQueries.length - 4, "more query", "more queries")}</p>{/if}
        {:else}
          <p class="small muted">No queries near page one.</p>
        {/if}
      </div>
      <div>
        <h3>AI-answer prompts missing the brand</h3>
        {#if b.matchedAeoPrompts.length}
          <ul class="prompts">
            {#each b.matchedAeoPrompts.slice(0, 3) as p (p.promptId)}
              <li>
                <span class="small">{p.text}</span>
                <span class="xsmall muted">mentioned in <span class="num">{pct(p.mentionRate)}</span> of answers · relevance <span class="num">{fmt(p.relevance)}</span></span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="small muted">No matched AEO prompts.</p>
        {/if}
      </div>
    </div>
  {:else}
    <p class="small muted">This run has no priority breakdown recorded.</p>
  {/if}

  {#if b?.excluded}
    <p class="small bad-text">Excluded from prioritisation: {b.exclusionReasons.join("; ")}</p>
  {/if}

  {#if conflicts.length}
    <div class="conflict" class:block={blocking.length > 0}>
      <p class="small">
        <strong>Cluster conflict.</strong>
        {#if blocking.length}
          {plural(blocking.length, "target query", "target queries")} overlap another page strongly enough to risk cannibalisation{#if warnings.length}, plus {plural(warnings.length, "weaker overlap")}{/if}.
        {:else}
          {plural(warnings.length, "weak overlap")} with other pages.
        {/if}
      </p>
      <ul>
        {#each (blocking.length ? blocking : warnings).slice(0, 4) as c, i (i)}
          <li class="small">
            “{c.candidate}” vs <ExternalLink href={c.competingUrl}>{pathOf(c.competingUrl)}</ExternalLink>
            <span class="muted">({c.matchedField} “{c.matchedText}”, similarity <span class="num">{fmt(c.similarity)}</span>)</span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  <p class="xsmall faint foot">
    Page crawled {relTime(detail.page.lastCrawledAt)} · {int(detail.page.wordCount)} words · last published {detail.page.cooldown.lastPublishedAt ? relTime(detail.page.cooldown.lastPublishedAt) : "never by this desk"}
    {#if detail.page.cooldown.inCooldown}{" · "}in cooldown for {plural(detail.page.cooldown.daysRemaining, "more day")}{/if}
  </p>
</section>

<style>
  .evidence {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) 0;
    border-top: 1px solid var(--hair);
    border-bottom: 1px solid var(--hair);
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  h2 {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .ink {
    color: var(--ink);
  }
  .summary {
    max-width: 80ch;
    color: var(--graphite);
    font-size: var(--t-sm);
  }
  .scores {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    margin: 0;
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    background: var(--card);
  }
  .scores > div {
    padding: var(--s-2) var(--s-3);
    border-left: 1px solid var(--hair);
  }
  .scores > div:first-child {
    border-left: 0;
  }
  dt {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  dd {
    margin: 2px 0 0;
    display: flex;
    align-items: center;
    gap: var(--s-2);
    font-size: var(--t-lg);
  }
  .meter {
    flex: 1;
    height: 3px;
    background: var(--wash-strong);
    border-radius: 2px;
    overflow: hidden;
  }
  .meter span {
    display: block;
    height: 100%;
    background: var(--graphite);
  }
  .lists {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--s-5);
  }
  h3 {
    font-size: var(--t-xs);
    font-weight: 500;
    color: var(--graphite);
    margin-bottom: var(--s-1);
  }
  table.compact td,
  table.compact th {
    padding: 3px var(--s-2) 3px 0;
  }
  table.compact th.r,
  table.compact td.r {
    padding-right: 0;
    padding-left: var(--s-2);
  }
  .prompts {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
  }
  .prompts li {
    display: grid;
  }
  .conflict {
    padding: var(--s-2) var(--s-3);
    border-left: 3px solid var(--warn);
    background: var(--warn-tint);
    border-radius: var(--r-sm);
  }
  .conflict.block {
    border-left-color: var(--bad);
    background: var(--bad-tint);
  }
  .conflict ul {
    margin: var(--s-1) 0 0;
    padding-left: var(--s-5);
  }
  .bad-text {
    color: var(--bad);
  }
  .foot {
    margin-top: calc(-1 * var(--s-1));
  }
</style>
