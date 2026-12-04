<script lang="ts">
  import { dateTime, int, pct, relTime, truncate } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { baselineViolations, controlTarget, fraction, groupControlsByCheck, label, missedControls } from "./evals";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  const view = $derived(data.negativeControls.data);
  const run = $derived(data.ncRun);
  /** The latest persisted suite run (current gate) wins over the committed snapshot. */
  const fromRun = $derived(!!run?.results.negative_controls);
  const summary = $derived(data.ncSummary);
  const controls = $derived(summary?.controls ?? []);
  const groups = $derived(groupControlsByCheck(controls));
  const baseline = $derived(baselineViolations(controls));
  const missed = $derived(missedControls(controls));
  const mutationTypes = $derived(groups.reduce((a, g) => a + g.controls.length, 0));
  const allCaught = $derived(!!summary && summary.overall.attempts > 0 && summary.overall.detected === summary.overall.attempts);
  const foreignSnapshot = $derived(!fromRun && view?.file ? !view.file.matchesWorkspace : false);
</script>

<Section
  id="negative-controls"
  testid="negative-controls"
  title="Negative controls"
  lede="Can the gate fail? Known corruptions are injected into real drafted hunks, and the check named for each one must catch it."
>
  {#snippet meta()}
    {#if fromRun && run}
      Latest suite run, <time datetime={run.createdAt} title={dateTime(run.createdAt)}>{relTime(run.createdAt)}</time>
    {:else if view?.file}
      Committed snapshot, {dateTime(view.file.generatedAt)}
    {/if}
  {/snippet}

  {#if data.negativeControls.error && !view}
    <ErrorNotice error={data.negativeControls.error} retry={data.negativeControls.load} />
  {:else if !view}
    <Loading label="Loading negative controls" />
  {:else if !summary}
    <EmptyState title="No negative-control results yet">
      Run the negative controls suite below. It mutates this workspace's real hunks and checks that every gate fires.
    </EmptyState>
  {:else}
    <div class="nc">
      <div class="lead">
        <p class="big num" data-testid="nc-headline">{fraction(summary.overall.detected, summary.overall.attempts)}</p>
        <p class="what">injected corruptions caught</p>
        <p class="small muted">
          <span class="num">{int(mutationTypes)}</span> mutation types on <span class="num">{int(summary.pages.length)}</span>
          {summary.pages.length === 1 ? "page" : "pages"}, detection rate <span class="num">{pct(summary.overall.rate)}</span>.
        </p>
        <p class="status">
          {#if allCaught}
            <Badge tone="ok">Every corruption caught</Badge>
          {:else}
            <Badge tone="bad">{int(missed.length)} missed</Badge>
          {/if}
        </p>
        {#if foreignSnapshot}
          <p class="small note">This snapshot was produced for a different site. Run the negative controls suite below to measure this workspace.</p>
        {/if}

        <div class="baseline" data-testid="nc-baseline">
          <h3>
            <span class="num">{int(summary.baselineRealViolations)}</span>
            real drafter {summary.baselineRealViolations === 1 ? "violation" : "violations"}, counted separately
          </h3>
          {#if summary.baselineRealViolations > 0}
            <p class="small">
              Unmodified drafts on {summary.baselineRealViolations === 1 ? "one page" : `${summary.baselineRealViolations} pages`} already fail a gate.
              These are real issues in the drafter's own output that the gate caught, not false positives, so they sit outside the
              <span class="num">{fraction(summary.overall.detected, summary.overall.attempts)}</span> above.
            </p>
            <ul>
              {#each baseline as b (b.target)}
                <li>
                  <span class="mono path">{controlTarget(b.target)}</span>
                  <span class="xsmall muted">{truncate(b.evidence, 220)}</span>
                </li>
              {/each}
            </ul>
          {:else}
            <p class="small muted">Every unmodified draft passes all gates, so nothing needs separating out.</p>
          {/if}
        </div>
      </div>

      <div class="scroll">
        <table class="data checks" data-testid="nc-breakdown">
          <caption class="visually-hidden">Injected corruptions caught, by check and mutation type</caption>
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Mutation</th>
              <th scope="col" class="r">Caught</th>
            </tr>
          </thead>
          {#each groups as g (g.gate)}
            <tbody>
              {#each g.controls as row, i (row.control)}
                <tr data-control={row.control}>
                  {#if i === 0}
                    <th scope="rowgroup" rowspan={g.controls.length} class="check" title={g.gate}>
                      {label(g.gate)}
                      <span class="num sum" class:miss={g.detected < g.attempts}>{fraction(g.detected, g.attempts)}</span>
                    </th>
                  {/if}
                  <td title={row.control}>{label(row.control)}</td>
                  <td class="r"><span class="num" class:miss={row.detected < row.attempts}>{fraction(row.detected, row.attempts)}</span></td>
                </tr>
              {/each}
            </tbody>
          {/each}
        </table>
      </div>
    </div>

    {#if missed.length}
      <div class="missed" role="group" aria-labelledby="nc-missed">
        <h3 id="nc-missed">Corruptions the gate let through</h3>
        <ul>
          {#each missed as m, i (`${m.control}${m.target}${i}`)}
            <li>
              <strong>{label(m.control)}</strong> at <span class="mono">{controlTarget(m.target)}</span>
              <span class="xsmall muted">{truncate(m.evidence, 220)}</span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
</Section>

<style>
  .nc {
    display: grid;
    grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
    gap: var(--s-7);
    align-items: start;
  }
  @container evals (max-width: 820px) {
    .nc {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .scroll {
    overflow-x: auto;
    min-width: 0;
  }
  .big {
    font-size: 3rem;
    line-height: 1;
    letter-spacing: -0.03em;
    color: var(--ink);
  }
  .what {
    font-family: var(--font-display);
    font-size: var(--t-lg);
    margin: var(--s-1) 0 var(--s-2);
  }
  .status {
    margin-top: var(--s-3);
  }
  .note {
    margin-top: var(--s-3);
    color: var(--warn);
  }
  .baseline {
    margin-top: var(--s-6);
    padding-top: var(--s-4);
    border-top: 1px solid var(--hair);
  }
  .baseline h3 {
    font-size: var(--t-md);
    margin-bottom: var(--s-2);
  }
  .baseline ul,
  .missed ul {
    list-style: none;
    margin: var(--s-3) 0 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
  }
  .baseline li,
  .missed li {
    display: grid;
    gap: 2px;
    padding-left: var(--s-3);
    border-left: 2px solid var(--warn-line);
  }
  .missed li {
    border-left-color: var(--bad);
  }
  .path {
    font-size: var(--t-xs);
    color: var(--ink);
  }
  .checks tbody + tbody {
    border-top: 1px solid var(--hair-strong);
  }
  .check {
    font-weight: 500;
    color: var(--ink);
    border-bottom: 1px solid var(--hair);
    border-right: 1px solid var(--hair);
    vertical-align: top;
    width: 34%;
  }
  .checks tbody tr:last-child .check {
    border-bottom: 0;
  }
  .sum {
    display: block;
    font-weight: 400;
    color: var(--graphite);
  }
  .miss {
    color: var(--bad);
    font-weight: 600;
  }
  .missed {
    margin-top: var(--s-6);
  }
  .missed h3 {
    font-size: var(--t-md);
    color: var(--bad);
  }
</style>
