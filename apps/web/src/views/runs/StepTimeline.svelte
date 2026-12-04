<script lang="ts">
  import { dateTime, duration, humanize, pathOf, plural, relTime, usd } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import { buildTimeline, clock, stageLabel, timelineSummary, type StageStatus, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusDot from "./StatusDot.svelte";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const run = $derived(c.runList.find((r) => r.id === c.selectedRunId) ?? null);
  const steps = $derived(c.steps.data && c.steps.data.runId === c.selectedRunId ? c.steps.data : null);
  const runState = $derived(steps?.state ?? run?.state ?? "queued");
  const timeline = $derived(steps ? buildTimeline(steps.steps, runState) : []);
  const summary = $derived(timelineSummary(timeline));
  const pinned = $derived(Boolean(router.query.run));

  const STATUS: Record<StageStatus, { label: string; tone: Tone; hollow?: boolean }> = {
    succeeded: { label: "Succeeded", tone: "ok" },
    failed: { label: "Failed", tone: "bad" },
    running: { label: "Running", tone: "info" },
    pending: { label: "Pending", tone: "neutral", hollow: true },
    skipped: { label: "Not reached", tone: "neutral", hollow: true },
    current: { label: "Waiting for review", tone: "warn" },
    passed: { label: "Approved", tone: "ok" },
    rejected: { label: "Rejected", tone: "bad" },
  };

  function stateTone(state: string): Tone {
    if (state === "published") return "ok";
    if (state === "awaiting_approval") return "warn";
    if (state === "failed" || state === "rejected") return "bad";
    return "info";
  }
</script>

<Panel title="Run step timeline" subtitle="Each durable step with its attempts, timings and errors.">
  {#snippet actions()}
    {#if live.state === "live"}<span class="xsmall faint">Updates live</span>{/if}
  {/snippet}

  {#if c.runs.error && !c.runs.data}
    <ErrorNotice error={c.runs.error} retry={c.runs.load} />
  {:else if !c.runs.data}
    <Loading label="Loading runs" />
  {:else if c.runList.length === 0}
    <EmptyState title="No runs yet">Start a refresh from the manual triggers. Its steps appear here as they run.</EmptyState>
  {:else}
    <div class="picker">
      <label for="{uid}-run" class="small">Run</label>
      <select id="{uid}-run" value={c.selectedRunId ?? ""} onchange={(e) => c.selectRun(e.currentTarget.value || null)}>
        {#each c.runList as r (r.id)}
          <option value={r.id}>{pathOf(r.page.url)} · {humanize(r.state).toLowerCase()} · {relTime(r.createdAt)}</option>
        {/each}
      </select>
      {#if pinned}
        <Button size="sm" variant="ghost" onclick={() => c.selectRun(null)}>Follow the live run</Button>
      {/if}
    </div>

    {#if run}
      <div class="run-head">
        <div class="run-title">
          <Badge tone={stateTone(runState)}>{humanize(runState)}</Badge>
          <a href={run.page.url} class="small" target="_blank" rel="noopener noreferrer">{pathOf(run.page.url)}<span class="visually-hidden"> (opens in a new tab)</span></a>
          {#if runState === "awaiting_approval"}
            <a class="small" href={router.href("inbox", run.id)}>Review in the inbox</a>
          {/if}
        </div>
        <dl class="stats">
          <div><dt>Trigger</dt><dd>{humanize(run.trigger)}</dd></div>
          <div><dt>Created</dt><dd class="num">{dateTime(run.createdAt)}</dd></div>
          <div><dt>Attempts</dt><dd class="num">{summary.attempts}{#if summary.retries}<span class="faint"> ({summary.retries} retried)</span>{/if}</dd></div>
          <div><dt>Step time</dt><dd class="num">{duration(summary.durationMs)}</dd></div>
          <div>
            <dt>Cost</dt>
            <dd class="num">{usd(run.costUsd)}{#if run.costIsEstimate}<span class="faint"> est.</span>{/if}</dd>
          </div>
          <div><dt>Run id</dt><dd><code class="num">{run.id.slice(0, 8)}</code></dd></div>
        </dl>
        {#if run.cooldownOverride}<p class="xsmall warn-text">This run overrode the publish cooldown.</p>{/if}
        {#if run.error}<p class="run-error small" role="status">{run.error}</p>{/if}
      </div>
    {/if}

    {#if c.steps.error && !steps}
      <ErrorNotice error={c.steps.error} retry={c.steps.load} />
    {:else if !steps}
      <Loading label="Loading run steps" />
    {:else}
      <ol class="timeline" data-testid="step-timeline" data-run-id={steps.runId} data-state={runState}>
        {#each timeline as e (e.stage)}
          {@const s = STATUS[e.status]}
          <li class="stage {e.status}" data-stage={e.stage} data-status={e.status}>
            <span class="node"><StatusDot tone={s.tone} hollow={s.hollow} /></span>
            <div class="body">
              <div class="line1">
                <span class="name">{stageLabel(e.stage)}</span>
                {#if e.gate}
                  <span class="status {s.tone}">{s.label}</span>
                {:else}
                  <span class="status {s.tone}">{s.label}</span>
                  {#if e.attempts.length}
                    <span class="xsmall faint">attempt <span class="num">{e.attempts.at(-1)?.attempt}</span>{e.retried ? ` of ${e.attempts.length}` : ""}</span>
                  {/if}
                {/if}
                {#if e.durationMs !== null}<span class="lat num">{duration(e.durationMs)}</span>{/if}
              </div>
              {#if e.attempts.length}
                <div class="line2 xsmall muted">
                  <span class="num">{clock(e.startedAt)}</span> to <span class="num">{e.finishedAt ? clock(e.finishedAt) : "now"}</span>{#if e.costUsd > 0}, <span class="num">{usd(e.costUsd)}</span>{/if}
                </div>
              {:else if e.gate && e.status === "current"}
                <p class="xsmall muted">The run stops here until a person approves or rejects it.</p>
              {:else if e.gate && e.status === "rejected" && run?.reviewNote}
                <p class="xsmall muted">{run.reviewNote}</p>
              {/if}
              {#if e.retried || e.status === "failed"}
                <ul class="attempts">
                  {#each e.attempts as a (a.id)}
                    <li class="xsmall">
                      <span>Attempt <span class="num">{a.attempt}</span></span>
                      <span class="status {STATUS[a.status as StageStatus]?.tone ?? 'neutral'}">{humanize(a.status)}</span>
                      <span class="num muted">{clock(a.startedAt)}, {duration(a.durationMs)}</span>
                      {#if a.error}<code class="err">{a.error}</code>{/if}
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </li>
        {/each}
      </ol>
      {#if summary.failures}
        <p class="xsmall muted foot">{plural(summary.failures, "failed attempt")}. Retryable errors back off and retry; the last failure fails the run and dead-letters its job.</p>
      {/if}
    {/if}
  {/if}
</Panel>

<style>
  .picker {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    margin-bottom: var(--s-3);
  }
  .picker select {
    flex: 1;
    min-width: 0;
    font-size: var(--t-sm);
  }
  .run-head {
    display: grid;
    gap: var(--s-2);
    padding-bottom: var(--s-3);
    margin-bottom: var(--s-3);
    border-bottom: 1px solid var(--hair);
  }
  .run-title {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  .stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-5);
    margin: 0;
  }
  .stats div {
    display: grid;
    gap: 1px;
  }
  .stats dt {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .stats dd {
    margin: 0;
    font-size: var(--t-sm);
    white-space: nowrap;
  }
  .run-error {
    font-family: var(--font-mono);
    color: var(--bad);
    background: var(--bad-tint);
    padding: var(--s-2) var(--s-3);
    border-radius: var(--r-sm);
    overflow-wrap: anywhere;
  }
  .warn-text {
    color: var(--warn);
  }
  .timeline {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .stage {
    position: relative;
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: var(--s-2);
    padding-bottom: var(--s-3);
  }
  /* The connector runs from this node to the next. */
  .stage::before {
    content: "";
    position: absolute;
    left: 9px;
    top: 14px;
    bottom: -2px;
    width: 1px;
    background: var(--hair-strong);
  }
  .stage:last-child::before {
    display: none;
  }
  .stage.pending::before,
  .stage.skipped::before {
    background: none;
    border-left: 1px dashed var(--hair-strong);
  }
  .node {
    display: flex;
    justify-content: center;
    padding-top: 5px;
  }
  .body {
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .line1 {
    display: flex;
    align-items: baseline;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  .name {
    font-weight: 500;
  }
  .skipped .name,
  .pending .name {
    color: var(--graphite);
  }
  .lat {
    margin-left: auto;
    color: var(--graphite);
  }
  .status {
    font-size: var(--t-xs);
    font-weight: 500;
    color: var(--graphite);
  }
  .status.ok {
    color: var(--ok);
  }
  .status.bad {
    color: var(--bad);
  }
  .status.warn {
    color: var(--warn);
  }
  .status.info {
    color: var(--act);
  }
  .attempts {
    list-style: none;
    margin: var(--s-1) 0 0;
    padding: var(--s-2) var(--s-3);
    background: var(--wash);
    border-radius: var(--r-sm);
    display: grid;
    gap: var(--s-1);
  }
  .attempts li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
    align-items: baseline;
  }
  .err {
    flex-basis: 100%;
    color: var(--bad);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .foot {
    margin-top: var(--s-2);
  }
</style>
