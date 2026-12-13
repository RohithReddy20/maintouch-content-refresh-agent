<script lang="ts">
  import { duration, humanize, int, plural, relTime, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { describeCron, queueTotals, stageLabel, stepCells, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const api = $derived(c.apiHealth.data);
  const health = $derived(c.health.data);
  const rel = $derived(c.reliability.data);
  const sched = $derived(c.schedule.data);
  const cms = $derived(c.cms.data);

  const worker = $derived(api?.worker ?? null);
  const engine = $derived.by((): { tone: Tone; word: string } => {
    if (!worker) return { tone: "idle", word: "Unknown" };
    if (!worker.enabled) return { tone: "bad", word: "Off" };
    if (!worker.started) return { tone: "bad", word: "Not started" };
    return worker.workersRunning ? { tone: "ok", word: "Running" } : { tone: "ink", word: "Ready to enqueue, separate worker" };
  });

  const queues = $derived(rel?.queues ?? null);
  const totals = $derived(queueTotals(queues));
  const queueState = $derived.by((): { tone: Tone; word: string } | null => {
    if (!totals) return null;
    if (totals.failed) return { tone: "bad", word: "Failing" };
    if (totals.retry) return { tone: "review", word: "Retrying" };
    if (totals.active || totals.queued) return { tone: "ink", word: "Working" };
    return { tone: "ok", word: "Idle" };
  });
  const deadLetters = $derived(rel?.deadLetters ?? null);
  const steps7d = $derived(rel?.steps7d ?? null);
  const stepStrip = $derived(steps7d ? stepCells(steps7d) : null);
  const failedSteps = $derived(rel?.recentFailedSteps ?? []);

  /** The API itself is unreachable: one notice instead of eight broken rows. */
  const fatal = $derived(c.apiHealth.error && !api ? c.apiHealth.error : null);

  const retryAll = () => {
    for (const r of [c.apiHealth, c.health, c.reliability, c.schedule, c.cms]) void r.load();
  };

  const adapterLabel = (t: string) => (t === "github_pr" ? "GitHub PR" : t === "webhook" ? "Webhook" : humanize(t));
  const detail = (d: Record<string, unknown>, k: string): unknown => d[k];
</script>

{#snippet checking()}
  <span class="r-state muted"><StatusMark tone="idle" />Checking…</span>
{/snippet}

{#snippet unavailable(retry: () => void)}
  <span class="r-state"><StatusMark tone="idle" />Unavailable</span>
  <span class="d"><button type="button" class="linkish" onclick={retry}>Check again</button></span>
{/snippet}

<section
  class="r-section"
  aria-labelledby="{uid}-h"
  data-testid="worker-status"
  data-status={health?.status ?? "unknown"}
  data-worker={worker ? (worker.workersRunning ? "running" : "stopped") : "unknown"}
>
  <header class="r-head">
    <h2 id="{uid}-h">System status</h2>
    <p class="r-sub">The machine behind every run.</p>
  </header>

  {#if fatal}
    <ErrorNotice error={fatal} retry={retryAll} />
  {:else}
    <div class="r-surface">
      <dl class="grid">
        <div class="row">
          <dt>Database</dt>
          <dd>
            {#if api}
              <span class="r-state"><StatusMark tone={api.db.ok ? "ok" : "bad"} />{api.db.ok ? "Connected" : "Unreachable"}</span>
              <span class="d"><span class="num">{duration(api.db.latencyMs)}</span> round trip{api.db.error ? `: ${api.db.error}` : ""}</span>
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>Workflow engine</dt>
          <dd>
            {#if api}
              <span class="r-state"><StatusMark tone={engine.tone} />{engine.word}</span>
              <span class="d">
                {#if worker?.enabled}pg-boss schema <code>{worker.schema ?? "—"}</code>, API up {duration(api.uptimeSec * 1000)}{:else}{worker?.note ?? "Crawls and refreshes need the worker."}{/if}
              </span>
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>Queues</dt>
          <dd>
            {#if totals && queueState}
              <span class="r-state"><StatusMark tone={queueState.tone} />{queueState.word}</span>
              <span class="d num">
                {int(totals.queued)} queued, {int(totals.active)} active, {int(totals.retry)} retrying, {int(totals.failed)} failed
              </span>
            {:else if c.reliability.error}
              {@render unavailable(c.reliability.load)}
            {:else if rel}
              <span class="r-state"><StatusMark tone="idle" />Not checked</span>
              <span class="d">Queue depths need the worker.</span>
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>Dead letters</dt>
          <dd>
            {#if deadLetters}
              <span class="r-state"><StatusMark tone={deadLetters.length ? "bad" : "ok"} />{deadLetters.length ? plural(deadLetters.length, "job") : "None"}</span>
              <span class="d">Jobs that ran out of retries.</span>
            {:else if c.reliability.error}
              {@render unavailable(c.reliability.load)}
            {:else if rel}
              <span class="r-state"><StatusMark tone="idle" />Not checked</span>
              <span class="d">Dead letters need the worker.</span>
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>Step attempts, last 7 days</dt>
          <dd>
            {#if steps7d && stepStrip}
              {#if steps7d.attempts}
                <PixelStrip
                  cells={stepStrip.cells}
                  size="xs"
                  columns={Math.min(25, stepStrip.cells.length)}
                  label="{plural(steps7d.attempts, 'step attempt')}: {int(steps7d.attempts - steps7d.failed - steps7d.running)} succeeded, {int(steps7d.failed)} failed, {int(steps7d.running)} running"
                />
              {/if}
              <span class="d num">
                {plural(steps7d.attempts, "attempt")}: {int(steps7d.attempts - steps7d.failed - steps7d.running)} succeeded, {int(steps7d.failed)} failed{#if steps7d.running}, {int(steps7d.running)} running{/if}.
                {int(steps7d.retried)} retried{#if steps7d.retried}, {int(steps7d.retriedSucceeded)} of them then succeeded{/if}.
                {#if stepStrip.hidden}One square per attempt; {int(stepStrip.hidden)} more succeeded attempts aren't drawn.{/if}
              </span>
            {:else if c.reliability.error}
              {@render unavailable(c.reliability.load)}
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>Weekly schedule</dt>
          <dd>
            {#if sched}
              {#if sched.enabled}
                <span class="r-state"><StatusMark tone={sched.engine.inSync === false ? "review" : "ok"} />{sched.engine.inSync === false ? "On, not synced" : "On"}</span>
                <span class="d">
                  {describeCron(sched.cron, sched.timezone)}, up to {plural(sched.maxRuns, "page")}. Next run {sched.nextRunAt ? relTime(sched.nextRunAt) : "not scheduled"}.
                  {#if sched.engine.inSync === false}pg-boss doesn't match the saved settings yet.{/if}
                </span>
              {:else}
                <span class="r-state"><StatusMark tone="idle" />Off</span>
                <span class="d">
                  When on, it refreshes up to {plural(sched.maxRuns, "page")}: {describeCron(sched.cron, sched.timezone)}.
                  <a href={router.href("brand", null, { section: "settings" })}>Open schedule settings</a>
                </span>
              {/if}
            {:else if c.schedule.error}
              {@render unavailable(c.schedule.load)}
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        <div class="row">
          <dt>CMS adapters</dt>
          <dd>
            {#if cms}
              {#each cms.adapters as a (a.adapterType)}
                <span class="r-state"
                  ><StatusMark tone={a.ok ? "ok" : "bad"} />{adapterLabel(a.adapterType)}{a.adapterType === cms.activeAdapter ? ", active" : ""}{a.ok ? "" : ", failing"}</span
                >
                {#if a.error}<span class="d r-err">{a.error}</span>{/if}
              {/each}
            {:else if c.cms.error}
              {@render unavailable(c.cms.load)}
            {:else}{@render checking()}{/if}
          </dd>
        </div>

        {#if api}
          <div class="row">
            <dt>LLM provider</dt>
            <dd>
              <span class="r-state">
                {#if api.llm.readiness}<StatusMark tone={api.llm.readiness.status === "ready" ? "ok" : api.llm.readiness.status === "unavailable" ? "bad" : "review"} />{/if}
                <code>{api.llm.provider ?? "none"}</code>{api.llm.readiness ? ` · ${api.llm.readiness.status}` : ""}
              </span>
              {#if api.llm.readiness}<span class="d">{api.llm.readiness.detail}</span>{/if}
              <span class="d">API version {api.version}</span>
            </dd>
          </div>
        {/if}
      </dl>

      {#if deadLetters && deadLetters.length}
        <div class="sub" id="runs-dead-letters" tabindex="-1" role="region" aria-label="Dead-lettered jobs">
          <h3 class="r-state"><StatusMark tone="bad" />{plural(deadLetters.length, "dead-lettered job")}</h3>
          <ul class="items">
            {#each deadLetters as d (d.id)}
              <li>
                <span><code>{d.sourceQueue ?? "unknown queue"}</code> <span class="r-note">dead-lettered {relTime(d.deadLetteredAt)}, after {plural(d.retryCount ?? 0, "retry", "retries")}</span></span>
                <span class="r-err">{truncate(d.error ?? "No error recorded", 240)}</span>
                {#if d.runId}<span><button type="button" class="linkish" onclick={() => c.selectRun(d.runId)}>Open its run's steps</button></span>{/if}
              </li>
            {/each}
          </ul>
          <p class="r-note">Fix the cause, then re-enqueue the job. Each run's failed attempts are on its step log.</p>
        </div>
      {/if}

      <div class="folds">
        {#if queues}
          <Disclosure title="Queue depths by queue">
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="table-scroll" tabindex="0" role="region" aria-label="Queue depths by queue">
              <table class="data">
                <thead>
                  <tr><th>Queue</th><th class="r">Queued</th><th class="r">Active</th><th class="r">Retrying</th><th class="r">Failed</th><th class="r">Done</th></tr>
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
            </div>
            <p class="r-note">Jobs of this workspace. pg-boss prunes completed jobs after its retention window.</p>
          </Disclosure>
        {/if}
        {#if cms || api}
          <Disclosure title="Adapter and provider details">
            <dl class="details">
              {#each cms?.adapters ?? [] as a (a.adapterType)}
                <dt>{adapterLabel(a.adapterType)}</dt>
                <dd>
                  Mode <code>{a.mode}</code>.
                  {#if a.adapterType === "github_pr"}
                    {#if detail(a.details, "gitVersion")}{detail(a.details, "gitVersion")}.{/if}
                    Mirror {detail(a.details, "seeded") ? "seeded" : "not seeded yet; the first publish seeds it"}.
                    {#if detail(a.details, "repo")}Repo <code>{detail(a.details, "repo")}</code>.{/if}
                  {:else if a.adapterType === "webhook"}
                    Sends to <code>{detail(a.details, "url") ?? "—"}</code>{detail(a.details, "loopback") ? ", the built-in loopback receiver" : ""}.
                    {detail(a.details, "secretConfigured") ? "Signing secret set." : "No signing secret set."}
                  {/if}
                </dd>
              {/each}
              {#if api}
                <dt>LLM routing</dt>
                <dd>{api.llm.selection}</dd>
              {/if}
            </dl>
          </Disclosure>
        {/if}
        {#if failedSteps.length}
          <Disclosure title="Recent failed step attempts">
            {#snippet summary()}{failedSteps.length}{/snippet}
            <ul class="items">
              {#each failedSteps as s (s.id)}
                <li>
                  <span>{stageLabel(s.step)}, attempt <span class="num">{s.attempt}</span> <span class="r-note">{relTime(s.startedAt)}</span></span>
                  <span class="r-err">{truncate(s.error ?? "No error recorded", 200)}</span>
                  <span><button type="button" class="linkish" onclick={() => c.selectRun(s.runId)}>Open its steps</button></span>
                </li>
              {/each}
            </ul>
          </Disclosure>
        {/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .grid {
    margin: 0;
    padding: var(--s-1) var(--s-4);
  }
  .row {
    display: grid;
    grid-template-columns: 9.5rem minmax(0, 1fr);
    gap: var(--s-3);
    padding: var(--s-3) 0;
    border-top: 1px solid var(--line);
  }
  .row:first-child {
    border-top: 0;
  }
  dt {
    font-size: var(--t-meta);
    line-height: var(--lh-ui);
    color: var(--text-2);
  }
  dd {
    margin: 0;
    min-width: 0;
    display: grid;
    justify-items: start;
    gap: var(--s-1);
  }
  .d {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .sub {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-3) var(--s-4);
    border-top: 1px solid var(--line);
  }
  .sub h3 {
    font-size: var(--t-ui);
  }
  .items {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .items li {
    display: grid;
    gap: 2px;
    padding: var(--s-2) 0;
    border-top: 1px solid var(--line);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .items li:first-child {
    border-top: 0;
  }
  .folds {
    padding: 0 var(--s-4);
  }
  .details {
    display: grid;
    gap: var(--s-1) var(--s-3);
    grid-template-columns: max-content minmax(0, 1fr);
    margin: 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .details dt {
    line-height: var(--lh-meta);
  }
  .details dd {
    display: block;
    overflow-wrap: anywhere;
  }
  @media (max-width: 599px) {
    .row {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--s-1);
    }
    .details {
      grid-template-columns: minmax(0, 1fr);
    }
    .details dd {
      margin-bottom: var(--s-2);
    }
  }
</style>
