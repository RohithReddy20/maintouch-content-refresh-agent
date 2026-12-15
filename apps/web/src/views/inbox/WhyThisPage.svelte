<script lang="ts">
  import type { RunDetail } from "$lib/api";
  import { int, pathOf, pct, plural, relTime } from "$lib/format";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { workspace } from "$lib/workspace.svelte";

  /**
   * Why this page was picked: each priority signal in words with its unit, the striking-distance queries, the AI-answer
   * prompts that miss the brand, and cluster conflicts. Folded by default (DESIGN_PLAN.md §1); no score bars.
   */
  let { detail }: { detail: RunDetail } = $props();

  const uid = $props.id();
  const b = $derived(detail.priority.breakdown);
  const gscLabel = $derived(workspace.current?.gscModeLabel ?? null);
  const gscLive = $derived(workspace.current?.gscMode === "live_oauth");
  const conflicts = $derived(detail.draft.cannibalization.targetQueryConflicts);
  const blocking = $derived(conflicts.filter((c) => c.severity === "block"));
  const shown = $derived((blocking.length ? blocking : conflicts).slice(0, 4));
  const of1 = (n: number) => `${n.toFixed(2)} of 1`;

  const signals = $derived(
    b
      ? [
          {
            label: "Striking distance",
            value: b.strikingDistance,
            text: b.strikingQueries.length
              ? `${plural(b.strikingQueries.length, "query", "queries")} at positions 8 to 20 with real impressions.`
              : "No queries near page one.",
          },
          {
            label: "AI-answer gap",
            value: b.aeoGap,
            text: b.matchedAeoPrompts.length ? `${plural(b.matchedAeoPrompts.length, "matched prompt")} where AI answers rarely name the brand.` : "No matched prompts.",
          },
          { label: "Search decay", value: b.gscDecay, text: b.gscDecay >= 0.3 ? "Clicks or position-adjusted click-through rate fell." : "No strong decline signal." },
          { label: "Staleness", value: b.staleness, text: b.staleness >= 0.3 ? "The page is old or names an outdated year." : "No strong age signal." },
        ].sort((x, y) => y.value - x.value)
      : [],
  );
</script>

<div class="why" data-testid="evidence">
  {#if detail.draft.summary && detail.run.state !== "no_changes"}
    <section>
      <h4>What the agent changed</h4>
      <p class="prose-sm">{detail.draft.summary}</p>
    </section>
  {/if}

  {#if b}
    <section>
      <h4>Priority {of1(b.total)}, from these signals</h4>
      <dl class="signals">
        {#each signals as s (s.label)}
          <div>
            <dt>{s.label} <span class="num">{of1(s.value)}</span></dt>
            <dd>{s.text}</dd>
          </div>
        {/each}
      </dl>
      {#if gscLabel}
        <p class="meta" class:review={!gscLive}>Search numbers come from {gscLabel}{gscLive ? "." : ", not live Search Console data."}</p>
      {/if}
    </section>

    {#if b.strikingQueries.length}
      <section>
        <h4 id="{uid}-sq">Striking-distance queries</h4>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-scroll" tabindex="0" role="region" aria-labelledby="{uid}-sq">
          <table class="data">
            <thead><tr><th>Query</th><th class="r">Average position</th><th class="r">Impressions</th></tr></thead>
            <tbody>
              {#each b.strikingQueries as q (q.query)}
                <tr><td>{q.query}</td><td class="r num">{q.position.toFixed(1)}</td><td class="r num">{int(q.impressions)}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    {#if b.matchedAeoPrompts.length}
      <section>
        <h4>AI-answer prompts</h4>
        <ul class="prompts">
          {#each b.matchedAeoPrompts as p (p.promptId)}
            <li>
              <p>{p.text}</p>
              <p class="meta">Named in <span class="num">{pct(p.mentionRate)}</span> of answers, relevance <span class="num">{of1(p.relevance)}</span></p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if b.excluded}
      <p class="bad-text">Excluded from prioritisation: {b.exclusionReasons.join("; ")}.</p>
    {/if}
  {:else}
    <p class="muted">This run has no priority breakdown recorded.</p>
  {/if}

  {#if conflicts.length}
    <section>
      <h4>Cluster conflict</h4>
      <p class:bad-text={blocking.length > 0} class:review={!blocking.length}>
        {#if blocking.length}
          {plural(blocking.length, "target query", "target queries")} overlap another page strongly enough to risk cannibalisation.
        {:else}
          {plural(conflicts.length, "weak overlap")} with other pages.
        {/if}
      </p>
      <ul class="plain">
        {#each shown as c, i (i)}
          <li>
            “{c.candidate}” against <ExternalLink href={c.competingUrl}>{pathOf(c.competingUrl)}</ExternalLink>
            <span class="muted">on its {c.matchedField} “{c.matchedText}”, similarity <span class="num">{of1(c.similarity)}</span></span>
          </li>
        {/each}
      </ul>
      {#if conflicts.length > shown.length}<p class="meta">And {plural(conflicts.length - shown.length, "more overlap")}.</p>{/if}
    </section>
  {/if}

  <p class="meta">
    Page crawled {relTime(detail.page.lastCrawledAt)}, {int(detail.page.wordCount)} words, {detail.page.cooldown.lastPublishedAt
      ? `last published ${relTime(detail.page.cooldown.lastPublishedAt)}`
      : "never published by this desk"}{detail.page.cooldown.inCooldown ? `, in cooldown for ${plural(detail.page.cooldown.daysRemaining, "more day")}` : ""}.
  </p>
</div>

<style>
  .why {
    display: grid;
    gap: var(--s-5);
    min-width: 0;
  }
  section {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  h4 {
    font-size: var(--t-ui);
    font-weight: 600;
  }
  .prose-sm {
    max-width: var(--measure);
    color: var(--text-2);
  }
  .signals {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
    gap: var(--s-3) var(--s-5);
    margin: 0;
  }
  dt {
    font-weight: 500;
  }
  dt .num {
    font-weight: 400;
    color: var(--text-2);
  }
  dd {
    margin: 2px 0 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .prompts {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
    max-width: var(--measure);
  }
  .plain {
    margin: 0;
    padding-left: var(--s-4);
    display: grid;
    gap: 2px;
    overflow-wrap: anywhere;
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .meta.review,
  .review {
    color: var(--review);
  }
  .bad-text {
    color: var(--bad);
  }
  .muted {
    color: var(--text-2);
  }
</style>
