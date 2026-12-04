<script lang="ts">
  import { RUBRIC_DIMENSIONS } from "@maintouch/shared";
  import { dateTime } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import ClaimTally from "./ClaimTally.svelte";
  import DeltaText from "./DeltaText.svelte";
  import { deltaCell, fixed, fraction, label, perPageRows, promptTag, roundMetricGroups, sharedRubric } from "./evals";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  const comparison = $derived(data.rounds.data);
  const rounds = $derived(comparison?.rounds ?? []);
  const delta = $derived(comparison?.deltas.length ? comparison.deltas[comparison.deltas.length - 1]! : null);
  const groups = $derived(roundMetricGroups(rounds, delta));
  const pages = $derived(perPageRows(rounds, delta, data.roundClaims.data ?? []));
  const rubric = $derived(sharedRubric(rounds));
  const latest = $derived(rounds.length ? rounds[rounds.length - 1]! : null);
  const earlier = $derived(rounds.slice(0, -1).reverse());
  const title = $derived(rounds.length >= 2 ? rounds.map((r, i) => `${i === 0 ? "Round" : "round"} ${r.index}`).join(" vs ") : "Round comparison");
  const failureRanks = $derived(Array.from({ length: Math.max(0, ...rounds.map((r) => r.judge.topFailureModes.length)) }, (_, i) => i));
</script>

<Section id="rounds" {title} lede="Frozen M1 eval snapshots from evals/rounds. Each round drafted the pages afresh with that round's prompt version.">
  {#snippet meta()}
    {#if latest?.generatedAt}Latest snapshot {dateTime(latest.generatedAt)}{/if}
  {/snippet}

  {#if data.rounds.error && !comparison}
    <ErrorNotice error={data.rounds.error} retry={data.rounds.load} />
  {:else if !comparison}
    <Loading label="Loading the round comparison" />
  {:else if rounds.length === 0}
    <EmptyState title="No round snapshots yet">
      Commit an M1 eval run as <code>evals/rounds/round-1/metrics.json</code>, then reload this page.
      {#each comparison.caveats as c (c)}<br />{c}{/each}
    </EmptyState>
  {:else}
    <div class="split">
      <div class="scroll">
        <table class="data metrics" data-testid="rounds-table">
          <caption class="visually-hidden">Eval metrics per round{delta ? ", with the change in the latest round" : ""}</caption>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              {#each rounds as r (r.round)}
                <th scope="col" class="r">
                  Round {r.index}
                  {#if r.promptVersion}<span class="ver" title={r.promptVersion}>prompt {promptTag(r.promptVersion)}</span>{/if}
                </th>
              {/each}
              {#if delta}<th scope="col" class="r">Change</th>{/if}
            </tr>
          </thead>
          {#each groups as g (g.label)}
            <tbody>
              <tr class="group">
                <th scope="colgroup" colspan={rounds.length + (delta ? 2 : 1)}>{g.label}</th>
              </tr>
              {#each g.rows as row (row.key)}
                <tr data-metric={row.key}>
                  <th scope="row" class="label">
                    {row.label}
                    {#if row.hint}<span class="hint">{row.hint}</span>{/if}
                  </th>
                  {#each row.values as v, i (i)}<td class="r num">{v}</td>{/each}
                  {#if delta}<td class="r"><DeltaText cell={row.delta} /></td>{/if}
                </tr>
              {/each}
            </tbody>
          {/each}
        </table>
      </div>

      <aside class="caveats" aria-labelledby="rounds-caveats">
        <h3 id="rounds-caveats">Read with care</h3>
        <ul>
          {#if latest}
            <li>
              {latest.pages.passed < latest.pages.total ? "Only " : ""}<span class="num">{fraction(latest.pages.passed, latest.pages.total)}</span> pages pass the eval gate in round {latest.index}{#each earlier as r (r.round)},
                <span class="num">{fraction(r.pages.passed, r.pages.total)}</span> in round {r.index}{/each}.
            </li>
          {/if}
          {#each rounds as r (r.round)}
            <li>Round {r.index} drafted with prompt <code>{r.promptVersion ?? "unknown"}</code>.</li>
          {/each}
          {#if rubric}<li>Every round was judged with rubric <code>{rubric}</code>, so scores share one scale.</li>{/if}
          {#each comparison.caveats as c (c)}<li>{c}</li>{/each}
        </ul>
      </aside>
    </div>

    <h3 class="sub" id="rounds-pages-title">Per page</h3>
    <p class="small muted legend">
      Claims per page:
      <span class="key v">verified</span>
      <span class="key nr">needs review</span>
      <span class="key u">ungrounded</span>
      {#if data.roundClaims.error}<span class="faint">(claim counts could not be loaded)</span>{/if}
    </p>
    <div class="scroll">
      <table class="data pages" data-testid="rounds-pages" aria-labelledby="rounds-pages-title">
        <thead>
          <tr>
            <th scope="col" rowspan="2">Page</th>
            {#each rounds as r (r.round)}<th scope="colgroup" colspan="3" class="grp">Round {r.index}</th>{/each}
            {#if delta}<th scope="col" rowspan="2" class="r">Score change</th>{/if}
          </tr>
          <tr>
            {#each rounds as r (r.round)}
              <th scope="col" class="r grp-start">Score</th>
              <th scope="col">Gate</th>
              <th scope="col">Claims</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each pages as p (p.url)}
            {@const last = p.rounds[p.rounds.length - 1]}
            <tr data-page={p.path}>
              <th scope="row" class="page">
                <ExternalLink href={p.url}>{p.path}</ExternalLink>
                {#if last && !last.passed && last.gateReasons.length}
                  <span class="reasons">{last.gateReasons.join("; ")}</span>
                {/if}
              </th>
              {#each p.rounds as pr, i (i)}
                {#if pr}
                  <td class="r num grp-start">{fixed(pr.score)}</td>
                  <td>
                    <Badge tone={pr.passed ? "ok" : "bad"} title={pr.gateReasons.join("; ") || undefined}>{pr.passed ? "Pass" : "Fail"}</Badge>
                  </td>
                  <td><ClaimTally claims={pr.claims} pending={data.roundClaims.loading} /></td>
                {:else}
                  <td colspan="3" class="faint grp-start">Not in this round</td>
                {/if}
              {/each}
              {#if delta}<td class="r"><DeltaText cell={deltaCell(p.delta, "none", "score")} /></td>{/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <details class="more">
      <summary>Judge score by rubric dimension, and the top failure modes</summary>
      <div class="more-grid">
        <table class="data">
          <caption class="visually-hidden">Mean judge score by rubric dimension</caption>
          <thead>
            <tr>
              <th scope="col">Dimension</th>
              {#each rounds as r (r.round)}<th scope="col" class="r">Round {r.index}</th>{/each}
              {#if delta}<th scope="col" class="r">Change</th>{/if}
            </tr>
          </thead>
          <tbody>
            {#each RUBRIC_DIMENSIONS as dim (dim)}
              {@const a = rounds.length >= 2 ? rounds[rounds.length - 2]!.perDimensionMean[dim] : null}
              {@const b = latest?.perDimensionMean[dim] ?? null}
              <tr>
                <th scope="row" class="label">{label(dim)}</th>
                {#each rounds as r (r.round)}<td class="r num">{fixed(r.perDimensionMean[dim])}</td>{/each}
                {#if delta}<td class="r"><DeltaText cell={deltaCell(a === null || b === null ? null : b - a, "none", "score")} /></td>{/if}
              </tr>
            {/each}
          </tbody>
        </table>
        <table class="data">
          <caption class="visually-hidden">Most frequent judge failure modes per round</caption>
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
                  <td>{#if f}{label(f.tag)} <span class="num muted">{f.count}</span>{/if}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  {/if}
</Section>

<style>
  .split {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(240px, 300px);
    gap: var(--s-7);
    align-items: start;
  }
  @container evals (max-width: 980px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .scroll {
    overflow-x: auto;
    min-width: 0;
  }
  .metrics .label,
  .data .label {
    min-width: 190px;
    font-weight: 400;
    color: var(--ink);
    white-space: normal;
    border-bottom: 1px solid var(--hair);
  }
  .metrics tbody tr:last-child .label {
    border-bottom: 0;
  }
  .metrics tbody th,
  .metrics tbody td {
    vertical-align: baseline;
  }
  .metrics .group th {
    padding-top: var(--s-4);
    font-size: var(--t-xs);
    font-weight: 600;
    color: var(--ink);
    border-bottom: 1px solid var(--hair-strong);
  }
  .metrics tbody:first-of-type .group th {
    padding-top: var(--s-2);
  }
  .ver {
    display: block;
    font-size: var(--t-xs);
    font-weight: 400;
    color: var(--faint);
    white-space: nowrap;
  }
  .hint {
    display: block;
    font-size: var(--t-xs);
    color: var(--faint);
  }
  .caveats {
    border-left: 2px solid var(--warn-line);
    padding: var(--s-1) 0 var(--s-1) var(--s-4);
  }
  .caveats h3 {
    font-size: var(--t-sm);
    margin-bottom: var(--s-2);
  }
  .caveats ul {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: var(--s-3);
    font-size: var(--t-sm);
    line-height: var(--lh-prose);
    color: var(--graphite);
  }
  .caveats code {
    font-size: 0.85em;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .sub {
    margin-top: var(--s-7);
    font-size: var(--t-md);
  }
  .legend {
    display: flex;
    gap: var(--s-3);
    align-items: center;
    flex-wrap: wrap;
    margin: var(--s-1) 0 var(--s-2);
  }
  .key::before {
    content: "";
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-right: 5px;
    vertical-align: 0;
  }
  .key.v::before {
    background: var(--ok);
  }
  .key.nr::before {
    background: var(--warn);
  }
  .key.u::before {
    background: var(--bad);
  }
  .pages .grp {
    text-align: left;
    border-left: 1px solid var(--hair);
    color: var(--ink);
  }
  .pages .grp-start {
    border-left: 1px solid var(--hair);
  }
  .pages thead tr:first-child th {
    border-bottom: 1px solid var(--hair);
  }
  .page {
    font-weight: 400;
    text-align: left;
    white-space: normal;
    border-bottom: 1px solid var(--hair);
    min-width: 240px;
  }
  .pages tbody tr:last-child .page {
    border-bottom: 0;
  }
  .reasons {
    display: block;
    margin-top: 2px;
    font-size: var(--t-xs);
    color: var(--graphite);
    max-width: 44ch;
  }
  .more {
    margin-top: var(--s-5);
  }
  .more summary {
    cursor: pointer;
    color: var(--act);
    font-size: var(--t-sm);
    width: fit-content;
  }
  .more-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: var(--s-6);
    margin-top: var(--s-3);
  }
</style>
