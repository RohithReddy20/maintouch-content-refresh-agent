<script lang="ts">
  import { dateTime, duration, humanize, int, plural, relTime, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import { describeCron, queueTotals, statusTone, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusDot from "./StatusDot.svelte";

  let { c }: { c: RunsConsole } = $props();

  const api = $derived(c.apiHealth.data);
  const health = $derived(c.health.data);
  const rel = $derived(c.reliability.data);
  const sched = $derived(c.schedule.data);
  const cms = $derived(c.cms.data);

  const STATUS_LABEL: Record<string, string> = { ok: "Healthy", degraded: "Degraded", critical: "Critical" };
  const overall = $derived(health?.status ?? null);
  const alertCounts = $derived.by(() => {
    const counts = { critical: 0, warning: 0, info: 0 };
    for (const a of health?.alerts ?? []) if (a.severity in counts) counts[a.severity as keyof typeof counts]++;
    return counts;
  });

  const worker = $derived(api?.worker ?? null);
  const engineTone = $derived<Tone>(!worker ? "neutral" : !worker.enabled || !worker.started ? "bad" : worker.workersRunning ? "ok" : "warn");
  const engineLabel = $derived(
    !worker ? "—" : !worker.enabled ? "Disabled" : !worker.started ? "Not started" : worker.workersRunning ? "Running" : "Started, no workers",
  );

  const queues = $derived(rel?.queues ?? null);
  const totals = $derived(queueTotals(queues));
  const deadLetters = $derived(rel?.deadLetters ?? null);
  const steps7d = $derived(rel?.steps7d ?? null);
  const failedSteps = $derived(rel?.recentFailedSteps ?? []);

  /** Anything that failed outright (API unreachable) collapses the strip into one notice. */
  const fatal = $derived(c.apiHealth.error && !api ? c.apiHealth.error : null);

  const retryAll = () => {
    for (const r of [c.apiHealth, c.health, c.reliability, c.schedule, c.cms]) void r.load();
  };

  const adapterLabel = (t: string) => (t === "github_pr" ? "GitHub PR" : t === "webhook" ? "Webhook" : humanize(t));
  const detail = (d: Record<string, unknown>, k: string): unknown => d[k];
</script>

{#snippet cellError(retry: () => void)}
  <span class="value"><StatusDot tone="neutral" hollow /> Unavailable</span>
  <button type="button" class="linkish xsmall" onclick={retry}>Try again</button>
{/snippet}

<section
  class="strip-wrap"
  aria-label="System health"
  data-testid="worker-status"
  data-status={overall ?? "unknown"}
  data-worker={worker ? (worker.workersRunning ? "running" : "stopped") : "unknown"}
>
  {#if fatal}
    <ErrorNotice error={fatal} retry={retryAll} />
  {:else}
    <div class="strip">
      <div class="cell overall {statusTone(overall)}">
        <span class="label">Overall</span>
        {#if health}
          <span class="value big"><StatusDot tone={statusTone(overall)} /> {STATUS_LABEL[health.status] ?? humanize(health.status)}</span>
          <span class="sub">
            {#if alertCounts.critical}<span class="num">{alertCounts.critical}</span> critical, {/if}<span class="num">{alertCounts.warning}</span>
            {alertCounts.warning === 1 ? "warning" : "warnings"}, <span class="num">{alertCounts.info}</span> info
          </span>
        {:else if c.health.error}
          {@render cellError(c.health.load)}
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">Database</span>
        {#if api}
          <span class="value"><StatusDot tone={api.db.ok ? "ok" : "bad"} /> {api.db.ok ? "Connected" : "Down"}</span>
          <span class="sub"><span class="num">{duration(api.db.latencyMs)}</span> round trip</span>
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">pg-boss engine</span>
        {#if api}
          <span class="value"><StatusDot tone={engineTone} /> {engineLabel}</span>
          <span class="sub">Schema <code>{worker?.schema ?? "—"}</code>, up {duration(api.uptimeSec * 1000)}</span>
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">Queues</span>
        {#if totals}
          <span class="value">
            <StatusDot tone={totals.failed ? "bad" : totals.retry ? "warn" : totals.active || totals.queued ? "info" : "ok"} />
            <span class="num">{int(totals.queued)}</span> queued
          </span>
          <span class="sub">
            <span class="num">{int(totals.active)}</span> active, <span class="num">{int(totals.retry)}</span> retrying,
            <span class="num">{int(totals.failed)}</span> failed
          </span>
        {:else if c.reliability.error}
          {@render cellError(c.reliability.load)}
        {:else if rel}
          <span class="value"><StatusDot tone="neutral" hollow /> No engine</span>
          <span class="sub">Queue counts need the worker</span>
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">Dead letters</span>
        {#if deadLetters}
          <span class="value"><StatusDot tone={deadLetters.length ? "bad" : "ok"} /> {deadLetters.length ? plural(deadLetters.length, "job") : "None"}</span>
          <span class="sub">Jobs that ran out of retries</span>
        {:else if rel}
          <span class="value"><StatusDot tone="neutral" hollow /> Not checked</span>
          <span class="sub">Needs the worker</span>
        {:else if c.reliability.error}
          {@render cellError(c.reliability.load)}
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">Steps, last 7 days</span>
        {#if steps7d}
          <span class="value">
            <StatusDot tone={steps7d.failed ? "warn" : "ok"} />
            <span class="num">{int(steps7d.attempts)}</span>
            {steps7d.attempts === 1 ? "attempt" : "attempts"}
          </span>
          <span class="sub">
            <span class="num">{int(steps7d.failed)}</span> failed, <span class="num">{int(steps7d.retried)}</span> retried{#if steps7d.running},
              <span class="num">{int(steps7d.running)}</span> running{/if}
          </span>
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">Weekly schedule</span>
        {#if sched}
          <span class="value">
            <StatusDot tone={!sched.enabled ? "neutral" : sched.engine.inSync === false ? "warn" : "ok"} hollow={!sched.enabled} />
            {sched.enabled ? describeCron(sched.cron, sched.timezone) : "Off"}
          </span>
          <span class="sub">
            {#if sched.enabled}
              Next run {sched.nextRunAt ? relTime(sched.nextRunAt) : "not scheduled"}, up to <span class="num">{sched.maxRuns}</span>
              {sched.maxRuns === 1 ? "page" : "pages"}
            {:else}
              Opt-in, would run {describeCron(sched.cron, sched.timezone)}. <a href={router.href("brand")}>Settings</a>
            {/if}
          </span>
          {#if sched.engine.inSync === false}<span class="sub warn-text">pg-boss doesn't match the settings yet</span>{/if}
        {:else if c.schedule.error}
          {@render cellError(c.schedule.load)}
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>

      <div class="cell">
        <span class="label">CMS adapters</span>
        {#if cms}
          {#each cms.adapters as a (a.adapterType)}
            <span class="value adapter" title={a.error ?? undefined}>
              <StatusDot tone={a.ok ? "ok" : "bad"} />
              {adapterLabel(a.adapterType)}
            </span>
          {/each}
          <span class="sub">Publishing through {adapterLabel(cms.activeAdapter)}</span>
        {:else if c.cms.error}
          {@render cellError(c.cms.load)}
        {:else}
          <span class="value faint">Checking</span>
        {/if}
      </div>
    </div>

    {#if deadLetters && deadLetters.length}
      <div class="dead" role="region" aria-label="Dead-lettered jobs">
        <h3 class="small">Dead-lettered jobs</h3>
        <table class="data">
          <thead>
            <tr><th>Queue</th><th>Error</th><th class="r">Retries</th><th>Run</th><th>Dead-lettered</th></tr>
          </thead>
          <tbody>
            {#each deadLetters as d (d.id)}
              <tr>
                <td><code>{d.sourceQueue ?? "—"}</code></td>
                <td class="err" title={d.error ?? undefined}>{truncate(d.error ?? "No error recorded", 160)}</td>
                <td class="r num">{d.retryCount ?? "—"}</td>
                <td>
                  {#if d.runId}<button type="button" class="linkish num" onclick={() => c.selectRun(d.runId)}>{d.runId.slice(0, 8)}</button>{:else}—{/if}
                </td>
                <td class="num">{dateTime(d.deadLetteredAt)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="xsmall muted">Fix the cause, then re-enqueue. Each job's run shows the failed attempts on the timeline.</p>
      </div>
    {/if}

    <div class="more">
      {#if queues}
        <details>
          <summary>Queue depths by queue</summary>
          <table class="data">
            <thead>
              <tr><th>Queue</th><th class="r">Queued</th><th class="r">Active</th><th class="r">Retrying</th><th class="r">Failed</th><th class="r">Completed</th></tr>
            </thead>
            <tbody>
              {#each Object.entries(queues) as [name, q] (name)}
                <tr>
                  <td><code>{name}</code></td>
                  <td class="r num">{int(q.queued)}</td>
                  <td class="r num">{int(q.active)}</td>
                  <td class="r num">{int(q.retry)}</td>
                  <td class="r num" class:bad-text={q.failed > 0}>{int(q.failed)}</td>
                  <td class="r num">{int(q.completed)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <p class="xsmall muted">Counts for this workspace's jobs. Completed jobs are pruned by pg-boss retention.</p>
        </details>
      {/if}
      {#if cms}
        <details>
          <summary>CMS adapter details</summary>
          <table class="data">
            <thead><tr><th>Adapter</th><th>Mode</th><th>Status</th><th>Details</th></tr></thead>
            <tbody>
              {#each cms.adapters as a (a.adapterType)}
                <tr>
                  <td>{adapterLabel(a.adapterType)}{a.adapterType === cms.activeAdapter ? " (active)" : ""}</td>
                  <td><code>{a.mode}</code></td>
                  <td>{#if a.ok}<span class="ok-text">OK</span>{:else}<span class="bad-text">{a.error ?? "Failing"}</span>{/if}</td>
                  <td class="small">
                    {#if a.adapterType === "github_pr"}
                      {#if detail(a.details, "gitVersion")}<span class="muted">{detail(a.details, "gitVersion")}</span>,{/if}
                      mirror {detail(a.details, "seeded") ? "seeded" : "not seeded yet (first publish seeds it)"}
                      {#if detail(a.details, "repo")}, repo <code>{detail(a.details, "repo")}</code>{/if}
                    {:else if a.adapterType === "webhook"}
                      <code>{detail(a.details, "url") ?? "—"}</code>{detail(a.details, "loopback") ? " (built-in loopback receiver)" : ""},
                      {detail(a.details, "secretConfigured") ? "signing secret set" : "no signing secret set"}
                    {:else}
                      —
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </details>
      {/if}
      {#if failedSteps.length}
        <details>
          <summary>Recent failed step attempts <span class="num">({failedSteps.length})</span></summary>
          <table class="data">
            <thead><tr><th>Step</th><th class="r">Attempt</th><th>Error</th><th>Run</th><th>When</th></tr></thead>
            <tbody>
              {#each failedSteps as s (s.id)}
                <tr>
                  <td>{humanize(s.step)}</td>
                  <td class="r num">{s.attempt}</td>
                  <td class="err" title={s.error ?? undefined}>{truncate(s.error ?? "—", 140)}</td>
                  <td><button type="button" class="linkish num" onclick={() => c.selectRun(s.runId)}>{s.runId.slice(0, 8)}</button></td>
                  <td class="num">{dateTime(s.startedAt)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </details>
      {/if}
      {#if api}
        <span class="xsmall faint llm" title={api.llm.selection}>LLM provider: <code>{api.llm.provider}</code>, API v{api.version}</span>
      {/if}
    </div>
  {/if}
</section>

<style>
  .strip-wrap {
    background: var(--card);
    border: 1px solid var(--hair);
    border-radius: var(--r-md);
  }
  .strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  }
  .cell {
    display: grid;
    align-content: start;
    gap: 2px;
    padding: var(--s-3) var(--s-4);
    border-right: 1px solid var(--hair);
    min-width: 0;
  }
  .cell:last-child {
    border-right: 0;
  }
  .overall {
    border-left: 3px solid var(--faint);
    border-top-left-radius: var(--r-md);
  }
  .overall.ok {
    border-left-color: var(--ok);
  }
  .overall.warn {
    border-left-color: var(--warn);
  }
  .overall.bad {
    border-left-color: var(--bad);
  }
  .label {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .value {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 500;
    font-size: var(--t-sm);
    flex-wrap: wrap;
  }
  .value.big {
    font-size: var(--t-lg);
    font-family: var(--font-display);
  }
  .sub {
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .adapter {
    font-weight: 500;
  }
  .dead {
    border-top: 1px solid var(--bad-line);
    background: var(--bad-tint);
    padding: var(--s-3) var(--s-4);
    display: grid;
    gap: var(--s-2);
  }
  .dead h3 {
    color: var(--bad);
  }
  .dead table {
    background: var(--card);
  }
  .more {
    border-top: 1px solid var(--hair);
    padding: var(--s-2) var(--s-4);
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--s-2) var(--s-5);
  }
  .more details {
    min-width: 0;
  }
  .more details[open] {
    flex-basis: 100%;
  }
  summary {
    cursor: pointer;
    font-size: var(--t-sm);
    color: var(--act);
    padding: 2px 0;
  }
  details table {
    margin: var(--s-2) 0;
  }
  .llm {
    margin-left: auto;
  }
  .err {
    font-family: var(--font-mono);
    font-size: var(--t-xs);
    color: var(--bad);
    overflow-wrap: anywhere;
  }
  .warn-text {
    color: var(--warn);
  }
  .bad-text {
    color: var(--bad);
  }
  .ok-text {
    color: var(--ok);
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
    justify-self: start;
  }
</style>
