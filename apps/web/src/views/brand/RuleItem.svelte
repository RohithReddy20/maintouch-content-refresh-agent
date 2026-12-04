<script lang="ts">
  import { acceptRule, ApiError, dismissRule } from "$lib/api";
  import { dateTime, humanize, relTime, shortSha } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { describeRulePayload, reasonLabel, ruleTypeLabel } from "./brand-format";
  import Quote from "./Quote.svelte";
  import type { EvalCase, Rule } from "./types";

  let {
    rule,
    evalCase,
    appliedVersion,
    activeVersion,
    highlighted = false,
    ondecided,
  }: {
    rule: Rule;
    evalCase?: EvalCase;
    /** Brand profile version the rule was applied in (accepted rules). */
    appliedVersion?: number | null;
    /** Version active before this decision, to tell "new version" from "already contained". */
    activeVersion?: number | null;
    highlighted?: boolean;
    ondecided: () => void;
  } = $props();

  let busy = $state<"accept" | "dismiss" | null>(null);
  let error = $state<unknown>(null);

  const prose = $derived(describeRulePayload(rule.rulePayload, rule.ruleType));
  const src = $derived(rule.source);
  const forbidden = $derived.by(() => {
    const exp = evalCase?.expectation;
    if (typeof exp !== "object" || exp === null) return [] as string[];
    const list = (exp as { forbiddenSubstrings?: unknown }).forbiddenSubstrings;
    return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : [];
  });
  const checkedBy = $derived.by(() => {
    const exp = evalCase?.expectation;
    if (typeof exp !== "object" || exp === null) return null;
    const c = (exp as { deterministicCheck?: unknown }).deterministicCheck;
    return typeof c === "string" ? c : null;
  });

  async function accept() {
    busy = "accept";
    error = null;
    try {
      const res = await acceptRule(rule.id);
      const v = res.profile.version;
      toast.push({
        tone: "ok",
        title: `Rule accepted, brand profile v${v} is now active`,
        body:
          activeVersion !== null && activeVersion !== undefined && v === activeVersion
            ? "The active profile already contained this change, so no new version was needed."
            : "Runs that start from now on use it. Runs already in flight keep the version they started with.",
      });
      ondecided();
    } catch (err) {
      error = err;
      if (err instanceof ApiError && err.status === 409) ondecided();
    } finally {
      busy = null;
    }
  }

  async function dismiss() {
    busy = "dismiss";
    error = null;
    try {
      await dismissRule(rule.id);
      toast.push({
        tone: "info",
        title: "Rule dismissed",
        body: "The brand profile is unchanged. The regression eval case stays, so the original mistake is still tested.",
      });
      ondecided();
    } catch (err) {
      error = err;
      if (err instanceof ApiError && err.status === 409) ondecided();
    } finally {
      busy = null;
    }
  }
</script>

<li class="rule" class:hl={highlighted} data-testid="rule-item" data-rule-id={rule.id} data-status={rule.status}>
  <div class="meta small">
    {#if rule.status === "pending"}
      <Badge tone="warn">Pending</Badge>
    {:else if rule.status === "accepted"}
      <Badge tone="ok">Accepted{appliedVersion ? ` in v${appliedVersion}` : ""}</Badge>
    {:else}
      <Badge tone="neutral">Dismissed</Badge>
    {/if}
    <span class="reason">{reasonLabel(rule.reasonCode)}</span>
    <span class="faint" aria-hidden="true">·</span>
    <span class="muted">{ruleTypeLabel(rule.ruleType)}</span>
    <span class="faint" aria-hidden="true">·</span>
    <span class="muted" title={dateTime(rule.createdAt)}>proposed {relTime(rule.createdAt)}</span>
    {#if rule.decidedAt}
      <span class="faint" aria-hidden="true">·</span>
      <span class="muted" title={dateTime(rule.decidedAt)}>decided {relTime(rule.decidedAt)}</span>
    {/if}
  </div>

  <p class="summary">{prose.summary}</p>
  {#if prose.quoted}
    <Quote mono={prose.quotedIsPattern}>{prose.quoted}</Quote>
  {/if}
  <p class="enforce small">
    <Badge tone={prose.enforced ? "ok" : "neutral"}>{prose.enforced ? "Enforced" : "Guidance"}</Badge>
    <span class="muted">{prose.enforcement}</span>
  </p>
  {#if rule.reviewerNote}
    <p class="small"><span class="muted">Reviewer's note:</span> <span class="note">{rule.reviewerNote}</span></p>
  {/if}

  <dl class="facts small">
    <dt>Source</dt>
    <dd>
      Rejected hunk
      {#if src.runId}
        in <a href={router.href("inbox", src.runId)}>run <span class="num">{shortSha(src.runId, 8)}</span></a>
      {/if}
      {#if src.pageUrl}
        on <ExternalLink href={src.pageUrl}>{src.pagePath ?? src.pageUrl}</ExternalLink>{#if src.anchor}<span class="muted">#{src.anchor}</span>{/if}
      {/if}
      {#if src.sectionHeading}<span class="muted"> in “{src.sectionHeading}”</span>{/if}
      {#if src.changeType}<span class="muted"> ({humanize(src.changeType).toLowerCase()} edit)</span>{/if}
    </dd>
    <dt>Regression case</dt>
    <dd>
      {#if rule.evalCaseId}
        <a href={router.href("evals", null, { case: rule.evalCaseId })}>{evalCase?.name ?? `Case ${shortSha(rule.evalCaseId, 8)}`}</a>
        {#if forbidden.length}
          <span class="muted"> A future draft must not contain “{forbidden.join("”, “")}”.</span>
        {/if}
        {#if checkedBy}<span class="muted"> Checked by the <code>{checkedBy}</code> invariant.</span>{/if}
      {:else}
        <span class="muted">None linked</span>
      {/if}
    </dd>
  </dl>

  <details>
    <summary class="small">Full rule text and rejected draft</summary>
    <p class="small prose">{rule.ruleText}</p>
    {#if src.proposedText}
      <p class="xsmall muted label">Rejected draft text</p>
      <Quote>{src.proposedText}</Quote>
    {/if}
  </details>

  {#if error}
    <ErrorNotice {error} />
  {/if}

  {#if rule.status === "pending"}
    <div class="actions">
      <Button
        variant="primary"
        size="sm"
        data-testid="rule-accept"
        busy={busy === "accept"}
        disabled={busy !== null || !prose.applicable}
        title={prose.applicable ? undefined : "This rule has no machine-applicable change"}
        onclick={accept}
      >
        Accept rule
      </Button>
      <Button size="sm" data-testid="rule-dismiss" busy={busy === "dismiss"} disabled={busy !== null} onclick={dismiss}>Dismiss</Button>
      <span class="xsmall muted">
        {prose.applicable ? "Accepting creates a new active brand profile version." : "Can't be accepted: dismiss it instead."}
      </span>
    </div>
  {/if}
</li>

<style>
  .rule {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-4) var(--s-4) var(--s-4) var(--s-4);
    border-top: 1px solid var(--hair);
    margin: 0 calc(-1 * var(--s-4));
    border-radius: var(--r-sm);
    transition: background-color 600ms ease;
  }
  .rule.hl {
    background: var(--act-tint);
    box-shadow: inset 3px 0 0 var(--act);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2);
  }
  .reason {
    font-weight: 600;
  }
  .summary {
    font-weight: 500;
  }
  .note {
    font-style: italic;
  }
  .enforce {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    flex-wrap: wrap;
  }
  .facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px var(--s-3);
    margin: 0;
  }
  dt {
    color: var(--graphite);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
  }
  details[open] {
    display: grid;
    gap: var(--s-2);
  }
  .label {
    margin-top: var(--s-2);
  }
  .actions {
    display: flex;
    gap: var(--s-2);
    align-items: center;
    flex-wrap: wrap;
    margin-top: var(--s-1);
  }
</style>
