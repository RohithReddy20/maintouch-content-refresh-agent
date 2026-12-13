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
  <td class="from" data-label="Saved run">
    {round !== null ? `Round ${round}` : "Saved case"}{#if runId},
      <a href={router.href("inbox", runId)} data-testid="eval-case-run-link">run <span class="mono">{shortSha(runId)}</span></a>{/if}
    {#if round === null}<span class="sub mono" title="Prompt version">{c.input.promptVersion}</span>{/if}
  </td>
  <td class="verdict" data-label="Original check">
    {#if stored}
      <span class="line"><Badge tone={stored.passed ? "ok" : "bad"}>{stored.passed ? "Pass" : "Fail"}</Badge><span class="num">{score5(stored.overallScore)}</span></span>
      {#if stored.gateReasons.length}<span class="sub">{stored.gateReasons.map(gateReason).join("; ")}.</span>{/if}
    {:else}
      <span class="muted">No eval recorded</span>
    {/if}
  </td>
  <td class="regate" data-label="Latest replay">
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
      <span class="muted">No replay yet</span>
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
  @container saved-cases (max-width: 820px) {
    tr {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--s-2) var(--s-4);
      padding: var(--s-4) 0;
      border-bottom: 1px solid var(--line-strong);
    }
    tr > th.page, tr > td[data-label] {
      display: block;
      min-width: 0;
      max-width: none;
      border: 0;
      padding: 0;
      overflow-wrap: anywhere;
      white-space: normal;
    }
    tr > th.page { font-size: var(--t-read); line-height: var(--lh-read); font-weight: 600; }
    .page, .from { grid-column: 1/-1; }
    .from a { display: inline-flex; align-items: center; gap: 4px; min-height: 44px; }
    .from { align-self: center; }
    td[data-label]::before {
      content: attr(data-label);
      color: var(--text-2);
      font-size: var(--t-meta);
      display: block;
      margin-bottom: 3px;
    }
    .from::before { display: inline; margin-right: var(--s-2); }
  }
  @container saved-cases (max-width: 340px) {
    tr { grid-template-columns: minmax(0, 1fr); }
  }
</style>
