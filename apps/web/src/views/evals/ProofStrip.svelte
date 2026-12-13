<script lang="ts">
  import { dateTime, int, plural, relTime } from "$lib/format";
  import PixelStrip, { type PixelCounts } from "$lib/ui/PixelStrip.svelte";
  import { fraction, passSummary, suiteLines, type SuiteState } from "./evals";
  import type { EvalsData } from "./state.svelte";

  /**
   * The first screenful: does the agent meet the bar. Four proofs, each a hero number, its pixels and one plain sentence
   * (DESIGN_PLAN.md §1, §6). The real numbers, including the unflattering ones.
   */
  let { data, benchmark }: { data: EvalsData; benchmark: boolean } = $props();

  const rounds = $derived(data.rounds.data?.rounds ?? []);
  const latest = $derived(rounds.length ? rounds[rounds.length - 1]! : null);
  const previous = $derived(rounds.length >= 2 ? rounds[rounds.length - 2]! : null);
  const blocked = $derived(latest ? latest.pages.total - latest.pages.passed : 0);

  const nc = $derived(data.ncSummary);
  const ncMissed = $derived(nc ? nc.overall.attempts - nc.overall.detected : 0);

  const regressionCases = $derived((data.cases.data?.items ?? []).filter((c) => c.kind === "regression"));
  const regRun = $derived(data.latestRun("regressions"));
  const regCounts = $derived.by((): PixelCounts => {
    const byCase = new Map((regRun?.results.regressions ?? []).map((r) => [r.caseId, r.status]));
    const counts = { ok: 0, review: 0, bad: 0, idle: 0 };
    for (const c of regressionCases) {
      const s = byCase.get(c.id);
      if (s === "caught_deterministically") counts.ok++;
      else if (s === "needs_judge") counts.review++;
      else if (s === "not_caught" || s === "error") counts.bad++;
      else counts.idle++;
    }
    return counts;
  });

  const lastRun = $derived(data.suiteRuns.data?.items[0] ?? null);
  const lastLines = $derived(lastRun ? suiteLines(lastRun.summary) : []);
  const SUITE_TONE: Record<SuiteState, "ok" | "bad" | "idle"> = { passed: "ok", failed: "bad", skipped: "idle" };
</script>

<dl class="proof" aria-label="Where quality stands">
  {#if benchmark}
    <div class="item" data-testid="proof-gate">
      <dt>Benchmark gate{latest ? `, round ${latest.index}` : ""}</dt>
      <dd class="hero">
        {#if latest}<span class="display num">{fraction(latest.pages.passed, latest.pages.total)}</span> <span class="unit">pages pass</span>{:else}<span
            class="display">—</span
          >{/if}
      </dd>
      <dd class="px">
        {#if latest}
          <PixelStrip
            counts={{ ok: latest.pages.passed, bad: blocked }}
            label="{fraction(latest.pages.passed, latest.pages.total)} pages pass the eval gate, {int(blocked)} blocked"
          />
        {/if}
      </dd>
      <dd class="sentence">
        {#if latest}
          {blocked === 0 ? "Every page passes the gate." : `${plural(blocked, "page")} ${blocked === 1 ? "is" : "are"} blocked by the gate.`}
          {#if previous}Round {previous.index} passed {fraction(previous.pages.passed, previous.pages.total)}.{/if}
        {:else if data.rounds.pending}
          Loading the round snapshots.
        {:else if data.rounds.error}
          The round snapshots could not be loaded.
        {:else}
          No round snapshot is committed yet.
        {/if}
      </dd>
    </div>

    <div class="item" data-testid="proof-controls">
      <dt>{!data.ncRun && data.negativeControls.data?.file && !data.negativeControls.data.file.matchesWorkspace ? "Benchmark negative controls" : "Negative controls"}</dt>
      <dd class="hero">
        {#if nc}<span class="display num">{fraction(nc.overall.detected, nc.overall.attempts)}</span> <span class="unit">corruptions caught</span>{:else}<span
            class="display">—</span
          >{/if}
      </dd>
      <dd class="px">
        {#if nc}
          <PixelStrip
            counts={{ ok: nc.overall.detected, bad: ncMissed }}
            columns={13}
            max={130}
            label="{fraction(nc.overall.detected, nc.overall.attempts)} injected corruptions caught, {int(ncMissed)} leaked"
          />
        {/if}
      </dd>
      <dd class="sentence">
        {#if nc}
          {#if ncMissed === 0}
            The gate blocked every corruption injected into real drafts{nc.baselineRealViolations
              ? `, and caught ${plural(nc.baselineRealViolations, "real violation")} in unmodified drafts`
              : ""}.
          {:else}
            {plural(ncMissed, "corruption")} got past the gate. {ncMissed === 1 ? "It is" : "They are"} listed first under Negative controls.
          {/if}
        {:else if data.negativeControls.pending}
          Loading the negative controls.
        {:else if data.negativeControls.error}
          The negative controls could not be loaded.
        {:else}
          Not measured yet. Run the negative controls suite below.
        {/if}
      </dd>
    </div>

  {:else}
    <div class="item" data-testid="proof-regressions">
      <dt>Regression cases</dt>
      <dd class="hero">
        {#if data.cases.data}<span class="display num">{int(regressionCases.length)}</span>
          <span class="unit">{regressionCases.length === 1 ? "case" : "cases"}</span>{:else}<span class="display">—</span>{/if}
      </dd>
      <dd class="px">
        {#if regressionCases.length}
          <PixelStrip
            counts={regCounts}
            max={40}
            label="{int(regCounts.ok)} caught by a guardrail, {int(regCounts.review)} need the judge, {int(regCounts.bad)} not caught, {int(
              regCounts.idle,
            )} not replayed yet"
          />
        {/if}
      </dd>
      <dd class="sentence">
        {#if !data.cases.data}
          {data.cases.pending ? "Loading the eval cases." : "The eval cases could not be loaded."}
        {:else if regressionCases.length === 0}
          None yet. Each edit you reject in the inbox becomes one, and it replays on every suite run.
        {:else if !regRun}
          From your rejections. Not replayed yet: run the regressions suite below.
        {:else if regCounts.bad}
          {int(regCounts.bad)} not caught at the last run. Each one is a rejected edit the gate would let through again.
        {:else}
          From your rejections. {int(regCounts.ok)} caught by a guardrail at the last run{regCounts.review ? `, ${int(regCounts.review)} left to the judge` : ""}.
        {/if}
      </dd>
    </div>

    <div class="item" data-testid="proof-last-run">
      <dt>Last suite run</dt>
      <dd class="hero">
        {#if lastRun}
          <time class="display" datetime={lastRun.createdAt} title={dateTime(lastRun.createdAt)}>{relTime(lastRun.createdAt)}</time>
        {:else}
          <span class="display">{data.suiteRuns.data ? "Never" : "—"}</span>
        {/if}
      </dd>
      <dd class="px">
        {#if lastRun}
          <PixelStrip
            cells={lastLines.map((l) => ({ tone: SUITE_TONE[l.state] }))}
            label={lastLines.map((l) => `${l.label} ${l.state}`).join(", ")}
          />
        {/if}
      </dd>
      <dd class="sentence">
        {#if lastRun}
          {passSummary(lastLines)}.
        {:else if data.suiteRuns.data}
          No suite has run on this workspace. The deterministic suites make no LLM calls.
        {:else}
          {data.suiteRuns.pending ? "Loading the suite runs." : "The suite runs could not be loaded."}
        {/if}
      </dd>
    </div>
  {/if}
</dl>

<style>
  .proof {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: var(--s-6);
    margin: var(--s-7) 0 0;
  }
  @container evals (max-width: 999px) {
    .proof {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      row-gap: var(--s-6);
    }
  }
  @container evals (max-width: 559px) {
    .proof {
      grid-template-columns: minmax(0, 1fr);
      row-gap: var(--s-5);
    }
  }
  /* Each proof spans four rows of the parent grid, so heroes, pixels and sentences line up across the strip. */
  .item {
    display: grid;
    grid-row: span 4;
    grid-template-rows: subgrid;
    row-gap: var(--s-2);
    align-content: start;
    padding-top: var(--s-3);
    border-top: 1px solid var(--line-strong);
    min-width: 0;
  }
  dt {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
  }
  dd {
    margin: 0;
    min-width: 0;
  }
  .hero {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0 var(--s-2);
  }
  .unit {
    color: var(--text-2);
  }
  .px {
    min-height: 10px;
  }
  .sentence {
    color: var(--text-2);
    max-width: 40ch;
  }
</style>
