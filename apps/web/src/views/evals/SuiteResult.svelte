<script lang="ts">
  import type { EvalSuiteRun } from "$lib/api";
  import { dateTime, duration, relTime, shortSha, usd } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import { failingItems, passSummary, suiteLines } from "./evals";

  let { run, runIds, testid }: { run: EvalSuiteRun; runIds?: string[]; testid?: string } = $props();

  const lines = $derived(suiteLines(run.summary));
  const STATE = {
    passed: { tone: "ok", label: "Passed" },
    failed: { tone: "bad", label: "Failed" },
    skipped: { tone: "neutral", label: "Skipped" },
  } as const;
</script>

<div class="result" data-testid={testid} data-passed={run.passed} data-suite-run-id={run.id}>
  <header>
    <Badge tone={run.passed ? "ok" : "bad"}>{run.passed ? "Passed" : "Failed"}</Badge>
    <p class="sum">{passSummary(lines)}</p>
    <p class="small muted">
      <span class="num">{duration(run.durationMs)}</span>
      · <span class="num">{usd(run.costUsd)}</span> LLM spend ·
      <time datetime={run.createdAt} title={dateTime(run.createdAt)}>{relTime(run.createdAt)}</time>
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
        {#if l.note}<p class="small muted note">{l.note}</p>{/if}
        {#if failing.length}
          <ul class="failing" aria-label="{l.label}: failing cases">
            {#each failing as item (item.key)}
              <li>
                <span class="title">{item.title}</span>
                {#if item.runId}<a class="small" href={router.href("inbox", item.runId)}>Open run</a>{/if}
                {#if item.detail}<span class="xsmall muted block">{item.detail}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ul>

  {#if runIds?.length}
    <p class="xsmall muted checked">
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
    display: flex;
    align-items: baseline;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  .sum {
    font-weight: 600;
  }
  .suites {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--hair);
  }
  .suite {
    padding: var(--s-2) 0;
    border-bottom: 1px solid var(--hair);
  }
  .line {
    display: flex;
    align-items: baseline;
    gap: var(--s-3);
    flex-wrap: wrap;
  }
  .name {
    min-width: 140px;
    font-weight: 500;
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-4);
    font-size: var(--t-sm);
    color: var(--graphite);
  }
  .fact .num {
    color: var(--ink);
  }
  .fact.ok .num {
    color: var(--ok);
  }
  .fact.warn .num {
    color: var(--warn);
  }
  .fact.bad .num {
    color: var(--bad);
    font-weight: 600;
  }
  .note {
    margin-top: 2px;
    padding-left: calc(140px + var(--s-3));
  }
  .failing {
    list-style: none;
    margin: var(--s-2) 0 0;
    padding: 0 0 0 var(--s-3);
    border-left: 2px solid var(--bad);
    display: grid;
    gap: var(--s-2);
  }
  .title {
    font-weight: 500;
  }
  .block {
    display: block;
  }
  .checked a {
    font-size: inherit;
  }
  @media (max-width: 720px) {
    .note {
      padding-left: 0;
    }
  }
</style>
