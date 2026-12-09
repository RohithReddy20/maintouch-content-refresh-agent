<script lang="ts">
  import type { EvalCase, JudgeCaseResult, RegressionCaseResult } from "$lib/api";
  import { dateTime, relTime, shortSha, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import { label } from "./evals";

  type Timed<T> = { result: T; at: string } | null;

  /** One regression case: an edit you rejected, the reason, what must catch a repeat, and the latest replay. */
  let {
    c,
    regression = null,
    judge = null,
    highlighted = false,
  }: {
    c: Extract<EvalCase, { kind: "regression" }>;
    regression?: Timed<RegressionCaseResult>;
    judge?: Timed<JudgeCaseResult>;
    /** Deep-linked via `?case=`. */
    highlighted?: boolean;
  } = $props();

  const runId = $derived(c.refreshRunId ?? c.input.runId);

  const REG_STATUS = {
    caught_deterministically: { tone: "ok", label: "Caught" },
    needs_judge: { tone: "warn", label: "Needs the judge" },
    not_caught: { tone: "bad", label: "Not caught" },
    error: { tone: "bad", label: "Error" },
  } as const;
  const RULE_STATUS = { pending: "awaits your decision", accepted: "accepted", dismissed: "dismissed", missing: "not found" } as const;
</script>

{#snippet when(at: string)}
  <time class="when" datetime={at} title={dateTime(at)}>{relTime(at)}</time>
{/snippet}

{#snippet runLink(id: string)}
  <a href={router.href("inbox", id)} data-testid="eval-case-run-link">run <span class="mono">{shortSha(id)}</span></a>
{/snippet}

<li class="case" data-testid="eval-case" data-case-id={c.id} data-kind={c.kind} class:hl={highlighted} aria-current={highlighted ? "true" : undefined}>
  <div class="head">
    <p class="page">{c.input.pagePath}</p>
    {#if c.input.sectionHeading || c.input.anchor}<p class="section">{c.input.sectionHeading || c.input.anchor}</p>{/if}
  </div>
  <dl class="fields">
    <div>
      <dt>Created by</dt>
      <dd>
        {#if c.input.scope === "run"}Your rejection of {#if runId}{@render runLink(runId)}{:else}a run{/if}. It replays the run's most representative edit.
        {:else}Your rejection of an edit in {#if runId}{@render runLink(runId)}{:else}a run{/if}.{/if}
        {@render when(c.createdAt)}
      </dd>
    </div>
    <div>
      <dt>Reason</dt>
      <dd>
        {label(c.expectation.reasonCode)}
        {#if c.input.note}<span class="note">“{truncate(c.input.note, 160)}”</span>{/if}
      </dd>
    </div>
    <div>
      <dt>Must be caught by</dt>
      <dd>
        {#if c.expectation.deterministicCheck}
          <span title={c.expectation.deterministicCheck}>{label(c.expectation.deterministicCheck)}</span>, once its rule is accepted.
        {:else}
          The judge only. No guardrail covers this reason.
        {/if}
        {#if c.expectation.ruleId}
          <a class="block" href={router.href("brand", null, { rule: c.expectation.ruleId })}
            >Proposed rule{regression ? ` ${RULE_STATUS[regression.result.ruleStatus]}` : ""}</a
          >
        {/if}
      </dd>
    </div>
    <div>
      <dt>Latest result</dt>
      <dd>
        {#if regression}
          {@const s = REG_STATUS[regression.result.status]}
          <span class="line"><Badge tone={s.tone}>{s.label}</Badge>{#if regression.result.caughtBy.length}<span class="aside"
                >by {regression.result.caughtBy.map(label).join(", ")}</span
              >{/if}</span>
          {#if regression.result.detail}<span class="detail" title={regression.result.detail}>{truncate(regression.result.detail, 180)}</span>{/if}
          {@render when(regression.at)}
          {#if judge && judge.result.status === "judged"}
            <span class="line judge">
              <Badge tone={judge.result.caught ? "ok" : "bad"}>Judge: {judge.result.verdict ?? "no verdict"}</Badge>
              {@render when(judge.at)}
            </span>
          {/if}
        {:else}
          Not replayed yet. Run the regressions suite below.
        {/if}
      </dd>
    </div>
  </dl>
  <details class="texts">
    <summary>Show the rejected text</summary>
    <div class="texts-body">
      <p class="k" id="{c.id}-orig">Original</p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="txt" tabindex="0" role="region" aria-labelledby="{c.id}-orig">{c.input.originalText || "(empty)"}</div>
      <p class="k" id="{c.id}-prop">Proposed, then rejected</p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="txt" tabindex="0" role="region" aria-labelledby="{c.id}-prop">{c.input.proposedText}</div>
    </div>
  </details>
</li>

<style>
  .case {
    display: grid;
    gap: var(--s-3);
    padding: var(--s-4) var(--s-3);
    margin: 0 calc(-1 * var(--s-3));
    border-bottom: 1px solid var(--line);
    scroll-margin: var(--s-8) 0;
  }
  /* The deep-linked case: a wash and an ink bar, like the active nav item. No motion. */
  .case.hl {
    background: var(--wash);
    box-shadow: inset 2px 0 0 var(--ink);
  }
  .head {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .page {
    font-weight: 500;
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .section {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: var(--s-3) var(--s-5);
    margin: 0;
  }
  .fields dt {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
    margin-bottom: 2px;
  }
  .fields dd {
    margin: 0;
    min-width: 0;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-1) var(--s-2);
  }
  .aside {
    color: var(--text-2);
  }
  .note,
  .detail,
  .when {
    display: block;
    margin-top: 2px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .note {
    font-style: italic;
  }
  .block {
    display: block;
    width: fit-content;
    margin-top: var(--s-1);
  }
  .judge {
    margin-top: var(--s-2);
  }
  .texts summary {
    width: fit-content;
    cursor: pointer;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--ink);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }
  @media (pointer: coarse) {
    .texts summary {
      padding: var(--s-3) 0;
    }
  }
  .texts-body {
    display: grid;
    gap: var(--s-1);
    margin-top: var(--s-2);
  }
  .k {
    margin-top: var(--s-2);
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .txt {
    font-size: var(--t-ui);
    white-space: pre-wrap;
    max-height: 12em;
    max-width: var(--measure);
    overflow: auto;
    padding: var(--s-2) var(--s-3);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-1);
  }
</style>
