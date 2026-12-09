<script lang="ts">
  import { dateTime, int, plural, relTime, truncate } from "$lib/format";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { baselineViolations, controlLabel, controlLines, controlTarget, fraction, label } from "./evals";
  import Section from "./Section.svelte";
  import type { EvalsData } from "./state.svelte";

  let { data }: { data: EvalsData } = $props();

  const view = $derived(data.negativeControls.data);
  const run = $derived(data.ncRun);
  /** The latest persisted suite run (current gate) wins over the committed snapshot. */
  const fromRun = $derived(!!run?.results.negative_controls);
  const summary = $derived(data.ncSummary);
  const controls = $derived(summary?.controls ?? []);
  const lines = $derived(controlLines(controls));
  const leaked = $derived(lines.filter((l) => !l.held));
  const baseline = $derived(baselineViolations(controls));
  const foreignSnapshot = $derived(!fromRun && view?.file ? !view.file.matchesWorkspace : false);
</script>

<Section
  id="negative-controls"
  testid="negative-controls"
  title="Negative controls"
  lede="Can the gate still fail? Known corruptions are injected into real drafted edits, and the guardrail named for each one must catch it."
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
      Run the negative controls suite below. It corrupts copies of this workspace's real edits and checks that every guardrail fires.
    </EmptyState>
  {:else}
    <p class="headline" data-testid="nc-headline">
      {#if leaked.length === 0}
        <strong>All {plural(lines.length, "kind")} of corruption held.</strong>
      {:else}
        <strong class="bad-text">{fraction(leaked.length, lines.length)} kinds of corruption leaked.</strong>
      {/if}
      {fraction(summary.overall.detected, summary.overall.attempts)} injected corruptions were caught across {plural(summary.pages.length, "page")}.
    </p>
    {#if foreignSnapshot}
      <p class="note">This snapshot was produced for a different site. Run the negative controls suite below to measure this workspace.</p>
    {/if}

    <ul class="controls" data-testid="nc-breakdown" aria-label="Injected corruptions, leaks first">
      {#each lines as l (`${l.gate}:${l.control}`)}
        <li class="control" data-control={l.control} data-state={l.held ? "held" : "leaked"}>
          <span class="state" class:leaked={!l.held}><i aria-hidden="true"></i>{l.held ? "Held" : "Leaked"}</span>
          <span class="what" title={l.control}>{controlLabel(l.control)}</span>
          <span class="gate">
            {l.held ? "Caught by" : "Should be caught by"}
            <span class="gate-name" title={l.gate}>{label(l.gate)}</span>
          </span>
          <span class="count">
            <PixelStrip size="sm" counts={{ ok: l.detected, bad: l.attempts - l.detected }} label="{fraction(l.detected, l.attempts)} caught" />
            <span class="num">{fraction(l.detected, l.attempts)}</span>
          </span>
          {#if l.misses.length}
            <ul class="misses" aria-label="Where it leaked">
              {#each l.misses as m, i (`${m.target}#${i}`)}
                <li>
                  <span class="target">{controlTarget(m.target)}</span>
                  {#if m.evidence}<span class="evidence">{truncate(m.evidence, 220)}</span>{/if}
                </li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>

    <div class="baseline" data-testid="nc-baseline">
      <h3>
        {#if summary.baselineRealViolations > 0}
          Also caught: {plural(summary.baselineRealViolations, "real violation")} in unmodified drafts
        {:else}
          No real violations in unmodified drafts
        {/if}
      </h3>
      {#if summary.baselineRealViolations > 0}
        <p class="baseline-lede">
          These are the drafter's own mistakes, not injected ones, so they sit outside the
          {fraction(summary.overall.detected, summary.overall.attempts)} above. The gate blocked them, which is why their edits never reach the inbox.
        </p>
        <ul>
          {#each baseline as b (b.target)}
            <li>
              <span class="target">{controlTarget(b.target)}</span>
              <span class="evidence">{truncate(b.evidence, 220)}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="baseline-lede">Every unmodified draft passes all guardrails, so nothing needs separating out.</p>
      {/if}
    </div>
  {/if}
</Section>

<style>
  .headline {
    font-size: var(--t-read);
    line-height: var(--lh-read);
    max-width: var(--measure);
  }
  .headline strong {
    font-weight: 600;
  }
  .note {
    margin-top: var(--s-2);
    color: var(--review);
    max-width: var(--measure);
  }

  /* One row per corruption: state, what it did, which guardrail, how many attempts were caught. */
  .controls {
    list-style: none;
    margin: var(--s-4) 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: max-content minmax(0, 1.1fr) minmax(0, 1fr) max-content;
    column-gap: var(--s-5);
    border-top: 1px solid var(--line-strong);
  }
  .control {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: subgrid;
    align-items: center;
    row-gap: var(--s-2);
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--line);
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 500;
    color: var(--ok);
  }
  .state i {
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    background: var(--ok-fill);
  }
  .state.leaked {
    color: var(--bad);
  }
  .state.leaked i {
    background: var(--bad-fill);
  }
  .what {
    color: var(--ink);
  }
  .gate {
    color: var(--text-2);
  }
  .gate-name {
    color: var(--ink);
  }
  .count {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--s-2);
    white-space: nowrap;
  }
  .misses {
    grid-column: 2 / -1;
    list-style: none;
    margin: 0;
    padding: 0 0 0 var(--s-3);
    border-left: 2px solid var(--bad-fill);
    display: grid;
    gap: var(--s-2);
  }
  @container evals (max-width: 599px) {
    .controls {
      grid-template-columns: minmax(0, 1fr) max-content;
      column-gap: var(--s-3);
    }
    .state {
      grid-column: 1;
      grid-row: 1;
    }
    .count {
      grid-column: 2;
      grid-row: 1;
    }
    .what,
    .gate,
    .misses {
      grid-column: 1 / -1;
    }
  }

  .target {
    display: block;
    color: var(--ink);
  }
  .evidence {
    display: block;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    max-width: var(--measure);
  }

  .baseline {
    margin-top: var(--s-6);
  }
  .baseline-lede {
    margin-top: var(--s-1);
    color: var(--text-2);
    max-width: var(--measure);
  }
  .baseline ul {
    list-style: none;
    margin: var(--s-3) 0 0;
    padding: 0;
    display: grid;
    gap: var(--s-3);
  }
  .baseline li {
    padding-left: var(--s-3);
    border-left: 2px solid var(--line-strong);
  }
</style>
