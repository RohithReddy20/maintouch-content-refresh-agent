<script lang="ts">
  import { RUBRIC_DIMENSIONS } from "@maintouch/shared";
  import type { ClaimCounts } from "$lib/api";
  import { dateTime, int, plural } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import Segmented from "$lib/ui/Segmented.svelte";
  import {
    comparisonGrade,
    deltaCell,
    fraction,
    gateReason,
    label,
    noiseBand,
    perPageRows,
    promptTag,
    roundMetricGroups,
    score5,
    scoreChange,
    sharedRubric,
    type MetricRow,
    type PageRound,
    type PageRow,
  } from "./evals";
  import GradeWord from "./GradeWord.svelte";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  const comparison = $derived(data.rounds.data);
  const rounds = $derived(comparison?.rounds ?? []);
  const delta = $derived(comparison?.deltas.length ? comparison.deltas[comparison.deltas.length - 1]! : null);
  const groups = $derived(roundMetricGroups(rounds, delta));
  const rows = $derived(groups.flatMap((g) => g.rows));
  const grade = $derived(comparisonGrade(rows));
  const noise = $derived(noiseBand(delta));
  const pages = $derived(perPageRows(rounds, delta, data.roundClaims.data ?? []));
  const rubric = $derived(sharedRubric(rounds));
  const latest = $derived(rounds.length ? rounds[rounds.length - 1]! : null);
  const previous = $derived(rounds.length >= 2 ? rounds[rounds.length - 2]! : null);
  const compared = $derived(!!previous && !!delta);
  const title = $derived(previous && latest ? `Round ${previous.index} vs round ${latest.index}` : "Round comparison");
  const failureRanks = $derived(Array.from({ length: Math.max(0, ...rounds.map((r) => r.judge.topFailureModes.length)) }, (_, i) => i));
  const anyUngraded = $derived(rows.some((r) => r.grade === null));

  type Show = "all" | "regression" | "improvement";
  let show = $state<Show>("all");
  const shown = $derived(
    groups.map((g) => ({ ...g, rows: show === "all" ? g.rows : g.rows.filter((r) => r.grade === show) })).filter((g) => g.rows.length > 0),
  );

  /** "2 improvements, 3 regressions, 3 ties and 1 within noise". */
  const gradeSentence = $derived.by(() => {
    if (!grade) return "";
    const c = grade.counts;
    const parts = [
      c.improvement ? plural(c.improvement, "improvement") : "",
      c.regression ? plural(c.regression, "regression") : "",
      c.tie ? plural(c.tie, "tie") : "",
      c.noise ? `${int(c.noise)} within noise` : "",
    ].filter(Boolean);
    return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : (parts[0] ?? "");
  });

  /** The gate's bar, read from a golden case's expectation (the same bar the rounds were gated with). */
  const bar = $derived(data.golden.data?.cases[0]?.expectation ?? null);

  const caveatCount = $derived((latest ? 1 : 0) + rounds.length + (rubric ? 1 : 0) + (comparison?.caveats.length ?? 0));

  function claimLabel(c: ClaimCounts): string {
    return `${int(c.verified)} verified, ${int(c.needs_review)} need review, ${int(c.ungrounded)} ungrounded`;
  }
  const claimTotal = (c: ClaimCounts) => c.verified + c.needs_review + c.ungrounded;
</script>

{#snippet caveats()}
  <ul class="caveats-list">
    {#if latest}
      <li>
        {latest.pages.passed < latest.pages.total ? "Only " : ""}{fraction(latest.pages.passed, latest.pages.total)} pages pass the eval gate in round
        {latest.index}{#if previous}, and {fraction(previous.pages.passed, previous.pages.total)} in round {previous.index}{/if}.
      </li>
    {/if}
    {#each rounds as r (r.round)}
      <li>Round {r.index} drafted with prompt <code>{r.promptVersion ?? "unknown"}</code>.</li>
    {/each}
    {#if rubric}<li>Every round was judged with rubric <code>{rubric}</code>, so scores share one scale.</li>{/if}
    {#each comparison?.caveats ?? [] as c (c)}<li>{c}</li>{/each}
  </ul>
{/snippet}

{#snippet pageCell(p: PageRow)}
  {@const last = p.rounds[p.rounds.length - 1]}
  <ExternalLink href={p.url}>{p.path}</ExternalLink>
  {#if last && !last.passed && last.gateReasons.length}
    <span class="reasons">Blocked in round {latest?.index}: {last.gateReasons.map(gateReason).join("; ")}.</span>
  {/if}
{/snippet}

{#snippet roundCell(pr: PageRound | null)}
  {#if pr}
    <span class="line">
      <Badge tone={pr.passed ? "ok" : "bad"}>{pr.passed ? "Pass" : "Fail"}</Badge>
      <span class="num">{score5(pr.score)}</span>
    </span>
    {#if pr.claims}
      <span class="line claims">
        <PixelStrip size="xs" counts={{ ok: pr.claims.verified, review: pr.claims.needs_review, bad: pr.claims.ungrounded }} label={claimLabel(pr.claims)} />
        <span class="num">{fraction(pr.claims.verified, claimTotal(pr.claims))} claims verified</span>
      </span>
    {:else if data.roundClaims.loading}
      <span class="line muted">Loading claims</span>
    {/if}
  {:else}
    <span class="muted">Not in this round</span>
  {/if}
{/snippet}

{#snippet change(row: MetricRow)}
  {#if row.delta}<span class="num delta {row.delta.tone}">{row.delta.text}</span>{/if}
{/snippet}

<Section
  id="rounds"
  {title}
  lede="These benchmark rounds are shared across websites. Each round drafted the same reference pages with its own prompt, then the judge and the gate scored them."
>
  {#snippet meta()}
    {#if latest?.generatedAt}Latest snapshot {dateTime(latest.generatedAt)}{/if}
  {/snippet}

  {#if data.rounds.error && !comparison}
    <ErrorNotice error={data.rounds.error} retry={data.rounds.load} />
  {:else if !comparison}
    <Loading label="Loading the round comparison" />
  {:else if rounds.length === 0}
    <EmptyState title="No round snapshots yet">
      Commit an eval run as <code>evals/rounds/round-1/metrics.json</code>, then reload this page.
      {#each comparison.caveats as c (c)}<br />{c}{/each}
    </EmptyState>
  {:else}
    {#if grade && compared && latest && previous}
      <div class="verdict">
        <p class="verdict-text" data-testid="rounds-grade">
          <span class="verdict-grade"><GradeWord grade={grade.overall} /></span> Round {latest.index} against round {previous.index}: {gradeSentence}.
        </p>
        <Segmented
          label="Show metrics"
          testidPrefix="rounds-show"
          options={[
            { value: "all", label: `All ${int(rows.length)} metrics` },
            { value: "regression", label: plural(grade.counts.regression, "regression") },
            { value: "improvement", label: plural(grade.counts.improvement, "improvement") },
          ]}
          bind:value={show}
        />
      </div>
    {/if}

    <div class="split">
      <div class="main">
        <table class="data metrics" data-testid="rounds-table">
          <caption class="visually-hidden">Eval metrics per round{compared ? ", with the change in the latest round and its grade" : ""}</caption>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              {#each rounds as r (r.round)}
                <th scope="col" class="r">
                  Round {r.index}
                  {#if r.promptVersion}<span class="ver" title={r.promptVersion}>Prompt {promptTag(r.promptVersion)}</span>{/if}
                </th>
              {/each}
              {#if compared}
                <th scope="col" class="r">Change</th>
                <th scope="col">Grade</th>
              {/if}
            </tr>
          </thead>
          {#each shown as g (g.label)}
            <tbody>
              <tr class="group">
                <th scope="colgroup" colspan={rounds.length + (compared ? 3 : 1)}>{g.label}</th>
              </tr>
              {#each g.rows as row (row.key)}
                <tr data-metric={row.key} data-grade={row.grade ?? "none"}>
                  <th scope="row" class="label">
                    {row.label}
                    {#if row.hint}<span class="hint">{row.hint}</span>{/if}
                  </th>
                  {#each row.values as v, i (i)}<td class="r num">{v}</td>{/each}
                  {#if compared}
                    <td class="r">{@render change(row)}</td>
                    <td><GradeWord grade={row.grade} /></td>
                  {/if}
                </tr>
              {/each}
            </tbody>
          {/each}
        </table>

        <!-- Below 600px the same rows become label and value stacks (no sideways scroll on a phone). -->
        <div class="stack">
          {#each shown as g (g.label)}
            <h3 class="stack-group">{g.label}</h3>
            <ul>
              {#each g.rows as row (row.key)}
                <li>
                  <p class="stack-label">{row.label}</p>
                  <dl>
                    {#each rounds as r, i (r.round)}
                      <div><dt>Round {r.index}</dt><dd class="num">{row.values[i]}</dd></div>
                    {/each}
                    {#if compared}
                      <div class="stack-change">
                        <dt>Change</dt>
                        <dd>{@render change(row)} <GradeWord grade={row.grade} /></dd>
                      </div>
                    {/if}
                  </dl>
                  {#if row.hint}<p class="hint">{row.hint}</p>{/if}
                </li>
              {/each}
            </ul>
          {/each}
        </div>

        {#if compared && anyUngraded && show === "all"}
          <p class="footnote">Counts that move with how many edits were drafted are not graded: neither direction is better.</p>
        {/if}
      </div>

      <section class="caveats" aria-labelledby="rounds-caveats">
        <h3 id="rounds-caveats">Read with care</h3>
        {@render caveats()}
      </section>
    </div>

    <div class="caveats-fold">
      <Disclosure title="Read with care">
        {#snippet summary()}{plural(caveatCount, "note")} on sample size and versions{/snippet}
        {@render caveats()}
      </Disclosure>
    </div>

    <h3 class="sub" id="rounds-pages-title">Per page</h3>
    <p class="sub-lede">
      {#if bar}
        A page passes when its judge score is at least {score5(bar.minOverallScore)}, no rubric dimension scores below {bar.minDimensionScore}{bar.invariantsMustPass
          ? ", every guardrail holds"
          : ""} and {bar.maxUngroundedClaims === 0 ? "no claim is ungrounded" : `at most ${plural(bar.maxUngroundedClaims, "claim")} ${bar.maxUngroundedClaims === 1 ? "is" : "are"} ungrounded`}.
      {:else}
        A page passes when the judge scores it high enough and every guardrail holds.
      {/if}
      {#if data.roundClaims.error}Claim counts could not be loaded.{/if}
    </p>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-scroll pages-scroll" tabindex="0" role="region" aria-labelledby="rounds-pages-title">
      <table class="data pages" data-testid="rounds-pages">
        <thead>
          <tr>
            <th scope="col">Page</th>
            {#each rounds as r (r.round)}<th scope="col">Round {r.index}</th>{/each}
            {#if compared}<th scope="col" class="r">Score change</th>{/if}
          </tr>
        </thead>
        <tbody>
          {#each pages as p (p.url)}
            <tr data-page={p.path}>
              <th scope="row" class="page">{@render pageCell(p)}</th>
              {#each p.rounds as pr, i (i)}
                <td class="round">{@render roundCell(pr)}</td>
              {/each}
              {#if compared}
                {@const c = deltaCell(p.delta, "none", "score")}
                <td class="r"><span class="num delta">{c.text}</span></td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <!-- Below 600px each page becomes a stack: the page, then its rounds side by side. -->
    <ul class="page-stack" aria-labelledby="rounds-pages-title">
      {#each pages as p (p.url)}
        <li>
          <p class="page">{@render pageCell(p)}</p>
          <dl>
            {#each p.rounds as pr, i (i)}
              <div><dt>Round {rounds[i]?.index}</dt><dd>{@render roundCell(pr)}</dd></div>
            {/each}
            {#if compared}
              <div><dt>Score change</dt><dd class="num">{deltaCell(p.delta, "none", "score").text}</dd></div>
            {/if}
          </dl>
        </li>
      {/each}
    </ul>

    <div class="judge">
      <Disclosure title="Judge scores by rubric dimension, and the top failure modes">
        {#snippet summary()}{plural(RUBRIC_DIMENSIONS.length, "dimension")}, each scored 1 to 5{/snippet}
        <div class="judge-grid">
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-scroll" tabindex="0" role="region" aria-label="Mean judge score by rubric dimension">
            <table class="data dims">
              <thead>
                <tr>
                  <th scope="col">Dimension</th>
                  {#each rounds as r (r.round)}<th scope="col" class="r">Round {r.index}</th>{/each}
                  {#if compared}
                    <th scope="col" class="r">Change</th>
                    <th scope="col">Grade</th>
                  {/if}
                </tr>
              </thead>
              <tbody>
                {#each RUBRIC_DIMENSIONS as dim (dim)}
                  {@const a = previous?.perDimensionMean[dim] ?? null}
                  {@const b = latest?.perDimensionMean[dim] ?? null}
                  {@const ch = scoreChange(a === null || b === null ? null : b - a, noise)}
                  <tr>
                    <th scope="row" class="label">{label(dim)}</th>
                    {#each rounds as r (r.round)}<td class="r num">{score5(r.perDimensionMean[dim])}</td>{/each}
                    {#if compared}
                      <td class="r"><span class="num delta {ch.delta.tone}">{ch.delta.text}</span></td>
                      <td><GradeWord grade={ch.grade} /></td>
                    {/if}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-scroll" tabindex="0" role="region" aria-label="Most frequent judge failure modes per round">
            <table class="data modes">
              <thead>
                <tr>
                  {#each rounds as r (r.round)}<th scope="col">Round {r.index} failure modes</th>{/each}
                </tr>
              </thead>
              <tbody>
                {#each failureRanks as i (i)}
                  <tr>
                    {#each rounds as r (r.round)}
                      {@const f = r.judge.topFailureModes[i]}
                      <td>{#if f}{label(f.tag)} <span class="num muted">on {plural(f.count, "page")}</span>{/if}</td>
                    {/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      </Disclosure>
    </div>
  {/if}
</Section>

<style>
  .verdict {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--s-3) var(--s-6);
    margin-bottom: var(--s-4);
  }
  .verdict-text {
    font-size: var(--t-read);
    line-height: var(--lh-read);
    max-width: var(--measure);
  }
  .verdict-grade {
    margin-right: var(--s-2);
  }
  .split {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(240px, 280px);
    gap: var(--s-7);
    align-items: start;
  }
  .main {
    min-width: 0;
  }
  .caveats-fold {
    display: none;
    margin-top: var(--s-5);
  }
  @container evals (max-width: 979px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
    .caveats {
      display: none;
    }
    .caveats-fold {
      display: block;
    }
  }

  /* Metrics table */
  .metrics .label {
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    font-weight: 400;
    color: var(--ink);
    white-space: normal;
    border-bottom: 1px solid var(--line);
    min-width: 180px;
  }
  .metrics tbody tr:last-child .label {
    border-bottom: 0;
  }
  .metrics tbody th,
  .metrics tbody td {
    vertical-align: baseline;
  }
  .metrics .group th {
    padding-top: var(--s-5);
    font-size: var(--t-ui);
    font-weight: 600;
    color: var(--ink);
  }
  .metrics tbody:first-of-type .group th {
    padding-top: var(--s-3);
  }
  .ver {
    display: block;
    font-weight: 400;
    color: var(--text-2);
  }
  .hint {
    display: block;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .delta {
    white-space: nowrap;
    color: var(--text-2);
  }
  .delta.ok {
    color: var(--ok);
    font-weight: 500;
  }
  .delta.bad {
    color: var(--bad);
    font-weight: 500;
  }
  .footnote {
    margin-top: var(--s-3);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }

  /* Narrow: label and value stacks instead of the table. */
  .stack {
    display: none;
  }
  @container evals (max-width: 599px) {
    .metrics {
      display: none;
    }
    .stack {
      display: block;
    }
  }
  .stack-group {
    margin-top: var(--s-5);
    padding-bottom: var(--s-2);
    border-bottom: 1px solid var(--line-strong);
  }
  .stack-group:first-child {
    margin-top: 0;
  }
  .stack ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .stack li {
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--line);
  }
  .stack li:last-child {
    border-bottom: 0;
  }
  .stack dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
    gap: var(--s-2) var(--s-3);
    margin: var(--s-1) 0 0;
  }
  .stack dt {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .stack dd {
    margin: 0;
  }
  .stack-change dd {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 2px var(--s-2);
  }
  .stack .hint {
    margin-top: var(--s-2);
  }

  /* Read with care */
  .caveats {
    padding-left: var(--s-4);
    border-left: 1px solid var(--line-strong);
  }
  .caveats h3 {
    margin-bottom: var(--s-3);
  }
  .caveats-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: var(--s-3);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .caveats-list code {
    color: var(--ink);
    overflow-wrap: anywhere;
  }

  /* Per page */
  .sub {
    margin-top: var(--s-7);
  }
  .sub-lede {
    margin: var(--s-1) 0 var(--s-3);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .pages {
    min-width: 640px;
  }
  .page {
    font-weight: 400;
    font-size: var(--t-ui);
    color: var(--ink);
    white-space: normal;
    border-bottom: 1px solid var(--line);
    min-width: 220px;
    vertical-align: top;
  }
  .pages tbody tr:last-child .page {
    border-bottom: 0;
  }
  .reasons {
    display: block;
    margin-top: var(--s-1);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: 48ch;
  }
  .round {
    min-width: 170px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--s-2);
  }
  .claims {
    margin-top: var(--s-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }

  .page-stack {
    display: none;
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line-strong);
  }
  @container evals (max-width: 599px) {
    .pages-scroll {
      display: none;
    }
    .page-stack {
      display: block;
    }
  }
  .page-stack li {
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--line);
  }
  .page-stack .page {
    border-bottom: 0;
  }
  .page-stack dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
    gap: var(--s-3);
    margin: var(--s-2) 0 0;
  }
  .page-stack dt {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    margin-bottom: 2px;
  }
  .page-stack dd {
    margin: 0;
    min-width: 0;
  }
  .page-stack .claims {
    flex-wrap: wrap;
  }

  /* Judge detail */
  .judge {
    margin-top: var(--s-6);
  }
  .judge-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
    gap: var(--s-6);
  }
  .dims .label {
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    font-weight: 400;
    color: var(--ink);
    white-space: normal;
    border-bottom: 1px solid var(--line);
  }
  .dims tbody tr:last-child .label {
    border-bottom: 0;
  }
  .dims {
    min-width: 440px;
  }
</style>
