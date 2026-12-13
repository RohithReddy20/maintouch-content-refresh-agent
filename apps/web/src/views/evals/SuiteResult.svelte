<script lang="ts">
  import type { EvalSuiteRun } from "$lib/api";
  import { dateTime, duration, relTime, shortSha, usd } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import PixelStrip from "$lib/ui/PixelStrip.svelte";
  import { failingItems, passSummary, suiteLines } from "./evals";

  let { run, runIds, testid }: { run: EvalSuiteRun; runIds?: string[]; testid?: string } = $props();

  const lines = $derived(suiteLines(run.summary));
  const STATE = {
    passed: { tone: "ok", label: "Passed", px: "ok" },
    failed: { tone: "bad", label: "Failed", px: "bad" },
    skipped: { tone: "neutral", label: "Skipped", px: "idle" },
  } as const;
</script>

<div class="result" data-testid={testid} data-passed={run.passed} data-suite-run-id={run.id}>
  <header>
    <p class="sum">
      {#if lines.every((line) => line.state === "skipped")}
            <Badge>Untested</Badge>
          {:else}
            <Badge tone={run.passed ? "ok" : "bad"}>{run.passed ? "Passed" : "Failed"}</Badge>
          {/if}
      <span>{passSummary(lines)}</span>
      <PixelStrip cells={lines.map((l) => ({ tone: STATE[l.state].px }))} label={lines.map((l) => `${l.label} ${l.state}`).join(", ")} />
    </p>
    <p class="meta">
      Took <span class="num">{duration(run.durationMs)}</span> with <span class="num">{usd(run.costUsd)}</span> in recorded model usage,
      <time datetime={run.createdAt} title={dateTime(run.createdAt)}>{relTime(run.createdAt)}</time>.
    </p>
  </header>

  <ul class="suites">
    {#each lines as l (l.suite)}
      {@const failing = l.state === "failed" ? failingItems(l.suite, run.results) : []}
      <li class="suite" data-suite={l.suite} data-state={l.state}>
        <div class="line">
          <span class="name">{l.label}</span>
          <Badge tone={STATE[l.state].tone}>{STATE[l.state].label}</Badge>
          <span class="facts">
            {#each l.facts as f (f.label)}
              <span class="fact {f.tone ?? ''}"><span class="num">{f.value}</span> {f.label}</span>
            {/each}
          </span>
        </div>
        {#if l.note}<p class="note">{l.note}</p>{/if}
        {#if failing.length}
          <ul class="failing" aria-label="{l.label}: failing cases">
            {#each failing as item (item.key)}
              <li>
                <span class="case-title">{item.title}</span>
                {#if item.runId}<a href={router.href("inbox", item.runId)}>Open the run</a>{/if}
                {#if item.detail}<span class="detail">{item.detail}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ul>

  {#if runIds?.length}
    <p class="checked">
      Checked runs:
      {#each runIds as id, i (id)}{i ? ", " : ""}<a class="mono" href={router.href("inbox", id)}>{shortSha(id)}</a>{/each}
    </p>
  {/if}
</div>

<style>
  .result {
    display: grid;
    gap: var(--s-3);
  }
  header {
    display: grid;
    gap: var(--s-1);
  }
  .sum {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--s-2) var(--s-3);
    font-weight: 600;
  }
  .meta,
  .checked {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .suites {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line);
  }
  .suite {
    padding: var(--s-2) 0;
    border-bottom: 1px solid var(--line);
  }
  .line {
    display: grid;
    grid-template-columns: minmax(140px, max-content) max-content minmax(0, 1fr);
    align-items: baseline;
    gap: var(--s-1) var(--s-3);
  }
  @container evals (max-width: 599px) {
    .line {
      grid-template-columns: minmax(0, 1fr) max-content;
    }
    .facts {
      grid-column: 1 / -1;
    }
  }
  .name {
    font-weight: 500;
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
    color: var(--text-2);
  }
  .fact .num {
    color: var(--ink);
  }
  .fact.ok .num {
    color: var(--ok);
  }
  .fact.warn .num {
    color: var(--review);
  }
  .fact.bad .num {
    color: var(--bad);
    font-weight: 600;
  }
  .note {
    margin-top: 2px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .failing {
    list-style: none;
    margin: var(--s-2) 0 0;
    padding: 0 0 0 var(--s-3);
    border-left: 2px solid var(--bad-fill);
    display: grid;
    gap: var(--s-2);
  }
  .failing li {
    display: flex;
    flex-wrap: wrap;
    gap: 2px var(--s-3);
    align-items: baseline;
  }
  .case-title {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .detail {
    flex-basis: 100%;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
