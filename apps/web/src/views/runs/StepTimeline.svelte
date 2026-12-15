<script lang="ts">
  import { dateTime, duration, humanize, pathOf, plural, relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import RecordedAssessment from "../inbox/RecordedAssessment.svelte";
  import { buildTimeline, clock, runStateTone, stageLabel, timelineSummary, triggerLabel, usd2, type StageStatus, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const selected = $derived(c.steps.data?.id === c.selectedRunId ? c.steps.data : null);
  const run = $derived(c.runList.find((r) => r.id === c.selectedRunId) ?? selected?.run ?? null);
  const steps = $derived(selected?.log ?? null);
  const runState = $derived(steps?.state ?? run?.state ?? "queued");
  const timeline = $derived(steps ? buildTimeline(steps.steps, runState) : []);
  const summary = $derived(timelineSummary(timeline));
  const pinned = $derived(Boolean(router.query.run));

  const STATUS: Record<StageStatus, { word: string; tone: Tone }> = {
    succeeded: { word: "Succeeded", tone: "ok" },
    failed: { word: "Failed", tone: "bad" },
    running: { word: "Running", tone: "ink" },
    pending: { word: "Pending", tone: "idle" },
    skipped: { word: "Not reached", tone: "idle" },
    current: { word: "Waiting for you", tone: "signal" },
    passed: { word: "Approved", tone: "ok" },
    rejected: { word: "Rejected", tone: "bad" },
  };
  const attemptTone = (s: string): Tone => STATUS[s as StageStatus]?.tone ?? "idle";
  const stateWord = (s: string) => (s === "no_changes" ? "No edit proposed" : humanize(s));
</script>

<section class="r-section" aria-labelledby="{uid}-h">
  <header class="r-head">
    <h2 id="{uid}-h">Runs and steps</h2>
    {#if pinned}
      <span class="r-tools"><Button size="sm" variant="ghost" onclick={() => c.selectRun(null)}>Follow the live run</Button></span>
    {/if}
    <p class="r-sub">
      {#if c.runs.data}{plural(c.runs.data.total, "run")}, newest first. Select one to read its step log: each attempt, how long it took and any error.{:else}Every refresh run and its step log.{/if}
    </p>
  </header>

  {#if c.runs.error && !c.runs.data}
    <ErrorNotice error={c.runs.error} retry={c.runs.load} />
  {:else if !c.runs.data}
    <div class="r-surface pad"><Loading label="Loading runs" /></div>
  {:else if c.runList.length === 0 && !pinned}
    <div class="r-surface">
      <EmptyState title="No runs yet">Start a refresh under Manual triggers. Its steps appear here while they run.</EmptyState>
    </div>
  {:else}
    <div class="r-surface split">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="list" tabindex="0" role="region" aria-label="Runs">
        <ul>
          {#each c.runList as r (r.id)}
            <li>
              <button type="button" class="run" aria-current={r.id === c.selectedRunId ? "true" : undefined} onclick={() => c.selectRun(r.id)}>
                <span class="r-state state"><StatusMark tone={runStateTone(r.state)} />{stateWord(r.state)}</span>
                <span class="cost num">{usd2(r.costUsd)}{r.costIsEstimate ? " est." : ""}</span>
                <span class="path">{pathOf(r.page.url)}</span>
                <span class="meta">{triggerLabel(r.trigger)}, {relTime(r.createdAt)}</span>
              </button>
            </li>
          {/each}
        </ul>
      </div>

      <div class="log">
        {#if run}
          <div class="run-head">
            <h3><a href={run.page.url} target="_blank" rel="noopener noreferrer">{pathOf(run.page.url)}<span class="visually-hidden"> (opens in a new tab)</span></a></h3>
            <p class="r-state"><StatusMark tone={runStateTone(runState)} />{stateWord(runState)}</p>
            {#if runState === "awaiting_approval"}
              <p class="r-note">This run stopped at human approval. <a href={router.href("inbox", run.id)}>Review its edits in the inbox</a></p>
            {/if}
            {#if runState === "no_changes"}
              {#if steps}
                <RecordedAssessment inputs={steps.draftInputs} reason={run.noChangeReason} />
              {/if}
              <a href={router.href("inbox", run.id, { filter: "all" })}>Open assessment in the inbox</a>
            {/if}
            <dl class="stats">
              <div><dt>Trigger</dt><dd>{triggerLabel(run.trigger)}</dd></div>
              <div><dt>Created</dt><dd class="num">{dateTime(run.createdAt)}</dd></div>
              <div><dt>Attempts</dt><dd class="num">{summary.attempts}{summary.retries ? `, ${summary.retries} retried` : ""}</dd></div>
              <div><dt>Step time</dt><dd class="num">{duration(summary.durationMs)}</dd></div>
              <div><dt>Cost</dt><dd class="num">{usd2(run.costUsd)}{run.costIsEstimate ? " estimated" : ""}</dd></div>
              <div><dt>Run id</dt><dd><code>{run.id.slice(0, 8)}</code></dd></div>
            </dl>
            {#if run.cooldownOverride}<p class="r-note">This run overrode the refresh cooldown.</p>{/if}
            {#if run.error}<p class="run-error r-err">{run.error}</p>{/if}
          </div>
        {/if}

        {#if c.steps.error && !steps}
          <ErrorNotice error={c.steps.error} retry={c.steps.load} />
        {:else if selected && !selected.run}
          <EmptyState title="This run is unavailable for this website">
            <Button size="sm" onclick={() => c.selectRun(null)}>Return to this website’s runs</Button>
          </EmptyState>
        {:else if !steps}
          <Loading label="Loading the step log" />
        {:else}
          <div class="cols" aria-hidden="true">
            <span>Started</span><span>Step</span><span>Status</span><span class="r">Duration</span><span class="r">Cost</span>
          </div>
          <ol class="steps" data-testid="step-timeline" data-run-id={steps.runId} data-state={runState}>
            {#each timeline as e (e.stage)}
              {@const s = STATUS[e.status]}
              <li class="step" class:quiet={e.status === "pending" || e.status === "skipped"} data-stage={e.stage} data-status={e.status}>
                <span class="t num">{e.attempts.length ? clock(e.startedAt) : ""}</span>
                <span class="name">{stageLabel(e.stage)}</span>
                <span class="r-state st"
                  ><StatusMark tone={s.tone} /><span>{s.word}{#if e.attempts.length > 1}<span class="muted num">, {e.attempts.length} attempts</span>{/if}</span></span
                >
                <span class="dur num">{e.durationMs !== null ? duration(e.durationMs) : ""}</span>
                <span class="cost num">{e.costUsd > 0 ? usd2(e.costUsd) : ""}</span>
                {#if e.gate && e.status === "current"}
                  <p class="note r-note">The run waits here until you approve or reject its edits. Nothing publishes before that.</p>
                {:else if e.gate && e.status === "rejected" && run?.reviewNote}
                  <p class="note r-note">Rejected: {run.reviewNote}</p>
                {/if}
                {#if e.retried || e.status === "failed"}
                  <ol class="attempts">
                    {#each e.attempts as a (a.id)}
                      <li>
                        <span class="t num">{clock(a.startedAt)}</span>
                        <span class="name">Attempt <span class="num">{a.attempt}</span></span>
                        <span class="r-state st"><StatusMark tone={attemptTone(a.status)} />{humanize(a.status)}</span>
                        <span class="dur num">{duration(a.durationMs)}</span>
                        <span class="cost"></span>
                        {#if a.error}<p class="note r-err">{a.error}</p>{/if}
                      </li>
                    {/each}
                  </ol>
                {/if}
              </li>
            {/each}
          </ol>
          {#if summary.failures}
            <p class="r-note foot">
              {plural(summary.failures, "failed attempt")}. Retryable errors back off and try again; the last failure fails the run and dead-letters its job.
            </p>
          {/if}
        {/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .pad {
    padding: 0 var(--s-4);
  }
  .split {
    display: grid;
    grid-template-columns: minmax(16rem, 22rem) minmax(0, 1fr);
    align-items: stretch;
  }
  .list {
    border-right: 1px solid var(--line);
    max-height: 36rem;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .list ul {
    list-style: none;
    margin: 0;
    padding: var(--s-1) 0;
  }
  .run {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 2px var(--s-3);
    width: 100%;
    padding: var(--s-2) var(--s-4);
    border: 0;
    border-left: 2px solid transparent;
    background: transparent;
    text-align: left;
    transition: background-color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .run:hover {
      background: var(--wash);
    }
  }
  /* Selected: ink bar and a wash (selection is ink, never orange; no motion on selection, R1). */
  .run[aria-current="true"] {
    background: var(--wash);
    border-left-color: var(--ink);
  }
  .state {
    font-size: var(--t-meta);
  }
  .run .cost {
    font-size: var(--t-meta);
    color: var(--text-2);
    text-align: right;
  }
  .path {
    grid-column: 1 / -1;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    grid-column: 1 / -1;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .log {
    min-width: 0;
    padding: var(--s-4) var(--s-5) var(--s-5);
    display: grid;
    align-content: start;
    gap: var(--s-3);
  }
  .run-head {
    display: grid;
    gap: var(--s-2);
    padding-bottom: var(--s-3);
    border-bottom: 1px solid var(--line);
  }
  .run-head h3 {
    font-size: var(--t-read);
    overflow-wrap: anywhere;
  }
  .stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-6);
    margin: 0;
  }
  .stats div {
    display: grid;
    gap: 1px;
  }
  .stats dt {
    font-size: var(--t-meta);
    color: var(--text-2);
  }
  .stats dd {
    margin: 0;
    white-space: nowrap;
  }
  .run-error {
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--bad-line);
    border-radius: var(--r-1);
  }
  /* The log: one line per step, columns like a build log. */
  .cols,
  .step,
  .attempts li {
    display: grid;
    grid-template-columns: 4.5rem minmax(7rem, 1fr) minmax(9rem, 1.2fr) 4.5rem 4rem;
    gap: 0 var(--s-3);
    align-items: baseline;
  }
  .cols {
    font-size: var(--t-meta);
    color: var(--text-2);
    padding-bottom: var(--s-1);
    border-bottom: 1px solid var(--line-strong);
  }
  .r,
  .dur,
  .cost {
    text-align: right;
  }
  .steps,
  .attempts {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .step {
    padding: var(--s-2) 0;
    border-bottom: 1px solid var(--line);
  }
  .t {
    color: var(--text-2);
    font-size: var(--t-meta);
  }
  .name {
    font-weight: 500;
  }
  .quiet .name,
  .quiet .st {
    color: var(--text-2);
  }
  .st {
    font-weight: 400;
    white-space: normal;
  }
  .dur,
  .step .cost {
    color: var(--text-2);
  }
  .note {
    grid-column: 2 / -1;
    margin-top: var(--s-1);
  }
  .attempts {
    grid-column: 1 / -1;
    margin-top: var(--s-2);
    padding: var(--s-1) 0;
    background: var(--wash);
    border-radius: var(--r-1);
  }
  .attempts li {
    padding: var(--s-1) 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .attempts .name {
    font-weight: 400;
    padding-left: var(--s-3);
  }
  .attempts .t {
    padding-left: var(--s-2);
  }
  .foot {
    margin-top: var(--s-1);
  }
  @media (max-width: 1100px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
    .list {
      border-right: 0;
      border-bottom: 1px solid var(--line);
      max-height: 18rem;
    }
  }
  @media (max-width: 599px) {
    .log {
      padding: var(--s-4);
    }
    .cols {
      display: none;
    }
    .step,
    .attempts li {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 2px var(--s-3);
    }
    .step .name {
      grid-column: 1;
      grid-row: 1;
    }
    .step > .st {
      grid-column: 1;
      grid-row: 2;
    }
    .step > .t {
      grid-column: 2;
      grid-row: 1;
      text-align: right;
    }
    .step > .dur {
      grid-column: 2;
      grid-row: 2;
    }
    .step > .cost {
      grid-column: 2;
      grid-row: 3;
    }
    .step > .cost:empty {
      display: none;
    }
    .attempts li > .name {
      grid-column: 1;
      grid-row: 1;
    }
    .attempts li > .st {
      grid-column: 1;
      grid-row: 2;
      padding-left: var(--s-3);
    }
    .attempts li > .t {
      grid-column: 2;
      grid-row: 1;
      text-align: right;
      padding-right: var(--s-2);
    }
    .attempts li > .dur {
      grid-column: 2;
      grid-row: 2;
      padding-right: var(--s-2);
    }
    .attempts li > .cost {
      display: none;
    }
    .note {
      grid-column: 1 / -1;
    }
    .attempts .note {
      padding: 0 var(--s-3);
    }
    .stats {
      gap: var(--s-2) var(--s-4);
    }
  }
</style>
