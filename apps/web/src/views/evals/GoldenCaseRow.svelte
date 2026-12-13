<script lang="ts">
  import type { EvalCase, GoldenCaseItem, GoldenCaseResult } from "$lib/api";
  import { dateTime, pathOf, relTime, shortSha } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import { gateReason, score5 } from "./evals";

  /** One golden case: a round's verdict on a page, pinned so a later gate cannot quietly pass what it once failed. */
  let {
    c,
    round = null,
    stored = null,
    golden = null,
    highlighted = false,
  }: {
    c: Extract<EvalCase, { kind: "golden" }>;
    /** The round whose run this case was pinned from, when known. */
    round?: number | null;
    stored?: GoldenCaseItem["latestEval"];
    golden?: { result: GoldenCaseResult; at: string } | null;
    highlighted?: boolean;
  } = $props();

  const runId = $derived(c.refreshRunId);
</script>

<tr data-testid="eval-case" data-case-id={c.id} data-kind={c.kind} class:hl={highlighted} aria-current={highlighted ? "true" : undefined}>
  <th scope="row" class="page">{pathOf(c.pageUrl ?? c.input.pageUrl)}</th>
  <td class="from">
    {round !== null ? `Round ${round}` : "Saved case"}{#if runId},
      <a href={router.href("inbox", runId)} data-testid="eval-case-run-link">run <span class="mono">{shortSha(runId)}</span></a>{/if}
    {#if round === null}<span class="sub mono" title="Prompt version">{c.input.promptVersion}</span>{/if}
  </td>
  <td class="verdict">
    {#if stored}
      <span class="line"><Badge tone={stored.passed ? "ok" : "bad"}>{stored.passed ? "Pass" : "Fail"}</Badge><span class="num">{score5(stored.overallScore)}</span></span>
      {#if stored.gateReasons.length}<span class="sub">{stored.gateReasons.map(gateReason).join("; ")}.</span>{/if}
    {:else}
      <span class="muted">No eval recorded</span>
    {/if}
  </td>
  <td class="regate">
    {#if golden && golden.result.status === "ok"}
      <span class="line">
        <Badge tone={golden.result.gatePassed ? "ok" : "bad"}>{golden.result.gatePassed ? "Pass" : "Fail"}</Badge>
        {#if golden.result.change === "loosened"}<Badge tone="bad">Loosened</Badge>{:else if golden.result.change === "tightened"}<Badge tone="warn"
            >Tightened</Badge
          >{/if}
      </span>
      {#if golden.result.detail}<span class="sub">{golden.result.detail}</span>{/if}
      <time class="sub" datetime={golden.at} title={dateTime(golden.at)}>{relTime(golden.at)}</time>
    {:else if golden}
      <span class="line"><Badge tone="bad">Error</Badge></span>
      <span class="sub">{golden.result.detail}</span>
    {:else}
      <span class="muted">Not re-gated yet</span>
    {/if}
  </td>
</tr>

<style>
  tr.hl > * {
    background: var(--wash);
  }
  tr.hl > :first-child {
    box-shadow: inset 2px 0 0 var(--ink);
  }
  .page {
    font-size: var(--t-ui);
    line-height: var(--lh-ui);
    font-weight: 500;
    color: var(--ink);
    white-space: normal;
    overflow-wrap: anywhere;
    vertical-align: top;
    border-bottom: 1px solid var(--line);
    min-width: 200px;
  }
  tr:last-child .page {
    border-bottom: 0;
  }
  .from {
    min-width: 180px;
  }
  .verdict {
    min-width: 220px;
    max-width: 380px;
  }
  .regate {
    min-width: 140px;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-1) var(--s-2);
  }
  .sub {
    display: block;
    margin-top: 2px;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
</style>
