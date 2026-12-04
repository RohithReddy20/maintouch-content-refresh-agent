<script lang="ts">
  import type { EvalCase, GoldenCaseItem, GoldenCaseResult, JudgeCaseResult, RegressionCaseResult } from "$lib/api";
  import { dateTime, int, pathOf, relTime, shortSha, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import { fixed, label } from "./evals";

  type Timed<T> = { result: T; at: string } | null;

  let {
    c,
    stored = null,
    regression = null,
    golden = null,
    judge = null,
    highlighted = false,
  }: {
    c: EvalCase;
    /** Golden only: the eval recorded when the run was evaluated. */
    stored?: GoldenCaseItem["latestEval"];
    regression?: Timed<RegressionCaseResult>;
    golden?: Timed<GoldenCaseResult>;
    judge?: Timed<JudgeCaseResult>;
    /** Deep-linked via `?case=`. */
    highlighted?: boolean;
  } = $props();

  const runId = $derived(c.refreshRunId ?? (c.kind === "regression" ? c.input.runId : null));
  const path = $derived(c.kind === "regression" ? c.input.pagePath : pathOf(c.pageUrl ?? c.input.pageUrl));

  const REG_STATUS = {
    caught_deterministically: { tone: "ok", label: "Caught" },
    needs_judge: { tone: "warn", label: "Needs the judge" },
    not_caught: { tone: "bad", label: "Not caught" },
    error: { tone: "bad", label: "Error" },
  } as const;
</script>

{#snippet when(at: string)}
  <time class="xsmall faint block" datetime={at} title={dateTime(at)}>{relTime(at)}</time>
{/snippet}

<tr data-testid="eval-case" data-case-id={c.id} data-kind={c.kind} class:hl={highlighted} aria-current={highlighted ? "true" : undefined}>
  <th scope="row" class="case">
    <span class="kind">{c.kind === "golden" ? "Golden" : "Regression"}</span>
    <span class="path mono">{path}</span>
    {#if c.kind === "regression"}
      <span class="xsmall muted">{c.input.sectionHeading || c.input.anchor}</span>
      <details class="texts">
        <summary>Rejected text</summary>
        <p class="lbl">Original</p>
        <p class="txt">{c.input.originalText || "(empty)"}</p>
        <p class="lbl">Proposed, rejected</p>
        <p class="txt">{c.input.proposedText}</p>
      </details>
    {/if}
  </th>

  <td class="source">
    {#if c.kind === "regression"}
      Rejected {c.input.scope === "run" ? "run" : "hunk"}
      {#if runId}
        in <a href={router.href("inbox", runId)} data-testid="eval-case-run-link">run <span class="mono">{shortSha(runId)}</span></a>
      {/if}
      {#if c.input.scope === "run"}<span class="xsmall muted block">Replays its most representative hunk</span>{/if}
    {:else}
      M1 golden set{#if runId},
        <a href={router.href("inbox", runId)} data-testid="eval-case-run-link">run <span class="mono">{shortSha(runId)}</span></a>{/if}
      <span class="xsmall muted block mono version" title="Prompt version">{c.input.promptVersion}</span>
    {/if}
    {@render when(c.createdAt)}
  </td>

  <td>
    {#if c.kind === "regression"}
      {label(c.expectation.reasonCode)}
      {#if c.input.note}<span class="xsmall muted block note">“{truncate(c.input.note, 160)}”</span>{/if}
    {:else}
      <span class="faint" aria-hidden="true">—</span><span class="visually-hidden">Not a rejection</span>
    {/if}
  </td>

  <td>
    {#if c.kind === "regression"}
      {#if c.expectation.deterministicCheck}
        <span title={c.expectation.deterministicCheck}>{label(c.expectation.deterministicCheck)}</span>
        <span class="xsmall muted block">must block a repeat</span>
      {:else}
        Judge only
        <span class="xsmall muted block">No deterministic guardrail covers this reason</span>
      {/if}
      {#if regression}<span class="xsmall muted block">Rule {regression.result.ruleStatus === "missing" ? "not found" : regression.result.ruleStatus}</span>{/if}
    {:else}
      Eval gate passes
      <span class="xsmall muted block">
        Mean <span class="num">≥ {c.expectation.minOverallScore}</span>, each dimension <span class="num">≥ {c.expectation.minDimensionScore}</span>{c.expectation
          .invariantsMustPass
          ? ", invariants pass"
          : ""}, at most <span class="num">{int(c.expectation.maxUngroundedClaims)}</span> ungrounded
      </span>
    {/if}
  </td>

  <td class="result">
    {#if c.kind === "regression"}
      {#if regression}
        {@const s = REG_STATUS[regression.result.status]}
        <Badge tone={s.tone}>{s.label}</Badge>
        {#if regression.result.caughtBy.length}<span class="xsmall muted">by {regression.result.caughtBy.map(label).join(", ")}</span>{/if}
        <span class="xsmall muted block detail" title={regression.result.detail}>{truncate(regression.result.detail, 180)}</span>
        {@render when(regression.at)}
        {#if judge && judge.result.status === "judged"}
          <span class="block judge">
            <Badge tone={judge.result.caught ? "ok" : "bad"}>Judge: {judge.result.verdict ?? "no verdict"}</Badge>
            {@render when(judge.at)}
          </span>
        {/if}
      {:else}
        <span class="faint">Not run yet</span>
        <span class="xsmall muted block">Run the regressions suite below.</span>
      {/if}
    {:else}
      {#if golden && golden.result.status === "ok"}
        <Badge tone={golden.result.gatePassed ? "ok" : "bad"}>{golden.result.gatePassed ? "Pass" : "Fail"}</Badge>
        {#if golden.result.change === "loosened"}<Badge tone="bad">Loosened</Badge>{:else if golden.result.change === "tightened"}<Badge tone="warn"
            >Tightened</Badge
          >{/if}
        <span class="xsmall muted block">Re-gated now: {golden.result.detail}</span>
        {@render when(golden.at)}
      {:else if golden}
        <Badge tone="bad">Error</Badge>
        <span class="xsmall muted block">{golden.result.detail}</span>
      {:else if stored}
        <Badge tone={stored.passed ? "ok" : "bad"}>{stored.passed ? "Pass" : "Fail"}</Badge>
        <span class="xsmall muted">score <span class="num">{fixed(stored.overallScore)}</span></span>
        {#if stored.gateReasons.length}<span class="xsmall muted block">{stored.gateReasons.join("; ")}</span>{/if}
        <span class="xsmall faint block">Stored eval, not re-gated yet</span>
      {:else}
        <span class="faint">No eval recorded</span>
      {/if}
    {/if}
  </td>
</tr>

<style>
  tr > * {
    vertical-align: top;
    transition: background-color 600ms ease;
  }
  tr.hl > * {
    background: var(--act-tint);
  }
  tr.hl > :first-child {
    box-shadow: inset 3px 0 0 var(--act);
  }
  .case {
    font-weight: 400;
    text-align: left;
    white-space: normal;
    border-bottom: 1px solid var(--hair);
    min-width: 220px;
    max-width: 320px;
  }
  .kind {
    display: block;
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .path {
    display: block;
    color: var(--ink);
    font-size: var(--t-xs);
    overflow-wrap: anywhere;
  }
  .block {
    display: block;
  }
  .source {
    min-width: 240px;
  }
  .source a,
  .version {
    white-space: nowrap;
  }
  .note {
    font-style: italic;
  }
  .result {
    min-width: 200px;
    max-width: 300px;
  }
  .detail {
    margin-top: 2px;
  }
  .judge {
    margin-top: var(--s-1);
  }
  .texts {
    margin-top: var(--s-1);
  }
  .texts summary {
    cursor: pointer;
    color: var(--act);
    font-size: var(--t-xs);
    width: fit-content;
  }
  .lbl {
    margin-top: var(--s-2);
    font-size: var(--t-xs);
    color: var(--graphite);
  }
  .txt {
    font-size: var(--t-xs);
    line-height: var(--lh-prose);
    white-space: pre-wrap;
    max-height: 12em;
    overflow: auto;
    padding: var(--s-1) var(--s-2);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
</style>
