<script lang="ts">
  import type { RunDetail } from "$lib/api";
  import { dateTime, duration, humanize, int, pct, relTime, usd } from "$lib/format";
  import { evalReasonText, sentence } from "./logic";
  import DraftEvidence from "./DraftEvidence.svelte";

  /** Cost, models, timings and the eval's scores: the machine behind the run, on demand. */
  let { detail }: { detail: RunDetail } = $props();

  const uid = $props.id();
  const ev = $derived(detail.eval);
  const run = $derived(detail.run);
</script>

<div class="details">
  {#if run.state !== "no_changes" && detail.steps.some(s => s.step === "drafting" && s.status === "succeeded")}
    <DraftEvidence inputs={detail.draft.inputs} />
  {/if}
  {#if ev}
    <section>
      <h4>Eval</h4>
      <p>
        Judge score <span class="num">{ev.overallScore.toFixed(2)} of 5</span>, {ev.passed ? "passed" : "below the bar"}{#if !ev.passed && ev.gateReasons.length}: {ev.gateReasons
            .map(evalReasonText)
            .join("; ")}{/if}. Judged by <code>{ev.judgeModel}</code>, rubric <code>{ev.rubricVersion}</code>.
      </p>
      <ul class="scores">
        {#each ev.scores as s (s.dimension)}
          <li>
            <p class="dim"><span>{humanize(s.dimension)}</span> <span class="num">{s.score} of 5</span></p>
            <p class="just">{s.justification}</p>
          </li>
        {/each}
      </ul>
      {#if ev.critique}<p class="muted prose-sm">{ev.critique}</p>{/if}
    </section>
  {/if}

  <section>
    <h4 id="{uid}-cost">Model usage for this refresh</h4>
    {#if detail.cost.byPurpose.length}
      <p class="muted">Excludes site setup and visibility checks. {detail.cost.costIsEstimate
        ? "Estimates use reference rates. Your provider determines charges and subscription usage."
        : "Your provider determines charges and subscription usage."}</p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-scroll" tabindex="0" role="region" aria-labelledby="{uid}-cost">
        <table class="data usage">
          <thead>
            <tr><th>Step</th><th class="r">Calls</th><th class="r">Uncached input</th><th class="r">Tokens out</th><th class="r">Cache read / write</th><th class="r">Value</th><th class="r">Time</th><th>Model</th></tr>
          </thead>
          <tbody>
            {#each detail.cost.byPurpose as p (p.purpose)}
              <tr>
                <td>{humanize(p.purpose)}</td>
                <td class="r num" data-label="Calls">{int(p.calls)}</td>
                <td class="r num" data-label="Uncached input">{int(p.inputTokens)}</td>
                <td class="r num" data-label="Tokens out">{int(p.outputTokens)}</td>
                <td class="r num" data-label="Cache read / write">{int(p.cacheReadTokens)} / {int(p.cacheWriteTokens)}</td>
                <td class="r num" data-label="Value">{usd(p.costUsd)}{p.costIsEstimate ? " est." : ""}</td>
                <td class="r num" data-label="Time">{duration(p.latencyMs)}</td>
                <td data-label="Model"><code>{p.models.join(", ")}</code></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="muted">No LLM calls were recorded for this run.</p>
    {/if}
  </section>

  {#if detail.steps.length}
    <section>
      <h4>Steps</h4>
      <ul class="steps">
        {#each detail.steps as s (s.id)}
          <li>
            <span>{humanize(s.step)}</span>
            <span class="muted">{s.status === "succeeded" ? duration(s.durationMs) : humanize(s.status)}{s.attempt > 1 ? `, attempt ${s.attempt}` : ""}{s.error ? `: ${s.error}` : ""}</span>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  <section>
    <h4>Run</h4>
    <dl class="facts">
      <dt>Started</dt>
      <dd title={dateTime(run.startedAt ?? run.createdAt)}>{relTime(run.startedAt ?? run.createdAt)}, {run.trigger === "m1_eval" ? "eval batch" : run.trigger}</dd>
      {#if run.draftModel}<dt>Drafted by</dt><dd><code>{run.draftModel}</code></dd>{/if}
      {#if detail.draft.diffStats}<dt>Page changed</dt><dd><span class="num">{pct(detail.draft.diffStats.ratio, 1)}</span> of the body</dd>{/if}
      {#if detail.draft.promptVersion}<dt>Prompt</dt><dd><code>{detail.draft.promptVersion}</code></dd>{/if}
      <dt>Run id</dt>
      <dd><code>{run.id}</code></dd>
      {#if run.revisionHash}<dt>Revision</dt><dd><code>{run.revisionHash}</code></dd>{/if}
      {#if run.error}<dt>Error</dt><dd class="bad-text">{sentence(run.error)}</dd>{/if}
    </dl>
  </section>
</div>

<style>
  .details {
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
  p {
    max-width: var(--measure);
  }
  .scores {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
    gap: var(--s-3) var(--s-5);
  }
  .dim {
    display: flex;
    justify-content: space-between;
    gap: var(--s-2);
    font-weight: 500;
  }
  .just {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .steps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .steps li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-2);
  }
  .facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: var(--s-1) var(--s-4);
    margin: 0;
  }
  dt {
    color: var(--text-2);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--text-2);
  }
  .bad-text {
    color: var(--bad);
  }
  .prose-sm {
    font-size: var(--t-ui);
  }
  @media (max-width: 700px) {
    table.usage, .usage tbody, .usage tr { display: block; width: 100%; }
    .usage thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .usage td { display: flex; justify-content: space-between; gap: var(--s-2); white-space: normal; text-align: right; }
    .usage td:first-child { font-weight: 600; }
    .usage td[data-label]::before { content: attr(data-label); color: var(--text-2); }
    .usage td code { min-width: 0; overflow-wrap: anywhere; }
  }
</style>
