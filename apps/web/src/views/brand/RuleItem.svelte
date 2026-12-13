<script lang="ts">
  import { acceptRule, ApiError, dismissRule } from "$lib/api";
  import { dateTime, relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { describeRulePayload, reasonLabel, ruleDirective } from "./brand-format";
  import Quote from "./Quote.svelte";
  import StatusMark from "./StatusMark.svelte";
  import type { EvalCase, Rule } from "./types";

  /**
   * One proposed rule, in the order you decide it (research-products.md, "Brand and rules"): what the rule says,
   * where it came from, then Accept / Dismiss. The `<li>` (and its test ids) lives in RulesQueue so the list can FLIP.
   */
  let {
    rule,
    evalCase,
    appliedVersion,
    activeVersion,
    ondecided,
  }: {
    rule: Rule;
    evalCase?: EvalCase;
    /** Brand profile version the rule was applied in (accepted rules). */
    appliedVersion?: number | null;
    /** Version active before this decision, to tell "new version" from "already contained". */
    activeVersion?: number | null;
    /** Called once the server has recorded the decision (or reported it was already decided). */
    ondecided: (ruleId: string) => void;
  } = $props();

  type Phase = "idle" | "accepting" | "dismissing" | "accepted" | "dismissed";
  let phase = $state<Phase>("idle");
  let acceptedVersion = $state<number | null>(null);
  let error = $state<unknown>(null);

  const src = $derived(rule.source);
  const prose = $derived(describeRulePayload(rule.rulePayload, rule.ruleType));
  const directive = $derived(ruleDirective(rule.rulePayload, rule.ruleType, src.sectionHeading));
  const pending = $derived(rule.status === "pending");
  const busy = $derived(phase === "accepting" || phase === "dismissing");
  const nextVersion = $derived(activeVersion ? activeVersion + 1 : null);
  /** "Locked CTA touched" reads mid-sentence as "locked CTA touched". */
  const reason = $derived.by(() => {
    const label = reasonLabel(rule.reasonCode);
    return label.charAt(0).toLowerCase() + label.slice(1);
  });

  const forbidden = $derived.by(() => {
    const exp = evalCase?.expectation;
    if (typeof exp !== "object" || exp === null) return [] as string[];
    const list = (exp as { forbiddenSubstrings?: unknown }).forbiddenSubstrings;
    return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : [];
  });

  async function accept() {
    phase = "accepting";
    error = null;
    try {
      const res = await acceptRule(rule.id);
      const v = res.profile.version;
      acceptedVersion = v;
      phase = "accepted";
      toast.push({
        tone: "ok",
        title: `Rule accepted, brand profile v${v} is now active`,
        body:
          activeVersion !== null && activeVersion !== undefined && v === activeVersion
            ? "The active profile already contained this change, so no new version was needed."
            : "Runs that start from now on use it. Runs already in flight keep the version they started with.",
      });
      ondecided(rule.id);
    } catch (err) {
      phase = "idle";
      error = err;
      if (err instanceof ApiError && err.status === 409) ondecided(rule.id);
    }
  }

  async function dismiss() {
    phase = "dismissing";
    error = null;
    try {
      await dismissRule(rule.id);
      phase = "dismissed";
      toast.push({
        tone: "info",
        title: "Rule dismissed",
        body: "The brand profile is unchanged. The regression eval case stays, so the original mistake is still tested.",
      });
      ondecided(rule.id);
    } catch (err) {
      phase = "idle";
      error = err;
      if (err instanceof ApiError && err.status === 409) ondecided(rule.id);
    }
  }
</script>

<div class="rule" class:busy={pending && busy} class:done={pending && (phase === "accepted" || phase === "dismissed")}>
  <div class="what">
    {#if !pending}
      <p class="status">
        {#if rule.status === "accepted"}
          <StatusMark tone="ok">Accepted{appliedVersion ? ` in v${appliedVersion}` : ""}</StatusMark>
        {:else}
          <StatusMark tone="idle">Dismissed</StatusMark>
        {/if}
        {#if rule.decidedAt}<span class="when" title={dateTime(rule.decidedAt)}>{relTime(rule.decidedAt)}</span>{/if}
      </p>
    {/if}
    <p class="directive">{directive.text}{directive.quote ? ":" : "."}</p>
    {#if directive.quote}
      <Quote code={directive.pattern} proposed={pending} size="read">{directive.quote}</Quote>
    {/if}
    <p class="enforce">{prose.enforced ? `Enforced. ${prose.enforcement}` : prose.enforcement}</p>
  </div>

  <div class="why">
    <p>
      From your rejection of the edit
      {#if src.sectionHeading}to “{src.sectionHeading}”{/if}
      {#if src.pageUrl}
        on <ExternalLink href={src.pageUrl}>{src.pagePath ?? src.pageUrl}</ExternalLink>.
      {:else}.{/if}
      Reason: {reason}.
      {#if src.runId}<a class="run" href={router.href("inbox", src.runId)}>Open the run</a>{/if}
      <span class="when" title={dateTime(rule.createdAt)}>Proposed {relTime(rule.createdAt)}.</span>
    </p>
    {#if rule.reviewerNote}<p class="note">Your note: “{rule.reviewerNote}”</p>{/if}
  </div>

  {#if error}<ErrorNotice {error} />{/if}

  {#if pending}
    <div class="decide">
      <div class="buttons">
        <Button
          variant="primary"
          data-testid="rule-accept"
          busy={phase === "accepting"}
          disabled={busy || phase === "accepted" || phase === "dismissed" || !prose.applicable}
          onclick={accept}
        >
          Accept rule
        </Button>
        <Button data-testid="rule-dismiss" busy={phase === "dismissing"} disabled={busy || phase === "accepted" || phase === "dismissed"} onclick={dismiss}>
          Dismiss
        </Button>
      </div>
      <p class="outcome" role="status">
        {#if phase === "accepting"}
          Accepting{nextVersion ? `, creating brand profile v${nextVersion}` : ""}…
        {:else if phase === "dismissing"}
          Dismissing…
        {:else if phase === "accepted"}
          <StatusMark tone="ok">Accepted{acceptedVersion ? `. Brand profile v${acceptedVersion} is now active` : ""}</StatusMark>
        {:else if phase === "dismissed"}
          <StatusMark tone="idle">Dismissed. The brand profile is unchanged</StatusMark>
        {:else if !prose.applicable}
          This rule has no change the agent can apply, so it can't be accepted. Dismiss it instead.
        {:else}
          Accepting adds it to the brand profile{nextVersion ? ` as v${nextVersion}` : ""}. New locks and banned claims also apply to drafts waiting for approval or publication.
        {/if}
      </p>
    </div>
  {/if}

  <Disclosure title="The rejected draft and its regression case">
    <div class="more">
      {#if src.proposedText}
        <div class="block">
          <p class="label">The draft you rejected</p>
          <Quote>{src.proposedText}</Quote>
        </div>
      {/if}
      <div class="block">
        <p class="label">Regression case</p>
        {#if rule.evalCaseId}
          <p>
            <a href={router.href("evals", null, { case: rule.evalCaseId })}>{evalCase?.name ?? "Open the eval case"}</a>
            keeps testing this mistake whether you accept or dismiss the rule.
            {#if forbidden.length}A future draft must not contain “{forbidden.join("”, “")}”.{/if}
          </p>
        {:else}
          <p class="muted">No regression case is linked to this rule.</p>
        {/if}
      </div>
      <div class="block">
        <p class="label">The rule as recorded</p>
        <p class="recorded">{rule.ruleText}</p>
      </div>
    </div>
  </Disclosure>
</div>

<style>
  .rule {
    display: grid;
    gap: var(--s-4);
    padding: var(--s-5) var(--s-5) 0;
    min-width: 0;
  }
  .rule.busy .what,
  .rule.busy .why,
  .rule.done .what,
  .rule.done .why {
    opacity: 0.6;
    transition: opacity var(--d-exit) var(--ease-out);
  }
  .what {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  .status {
    display: flex;
    gap: var(--s-3);
    align-items: baseline;
  }
  .directive {
    font-size: var(--t-read);
    line-height: var(--lh-ui);
    font-weight: 600;
    max-width: var(--measure);
  }
  .enforce,
  .when {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
  }
  .run {
    white-space: nowrap;
  }
  .why {
    display: grid;
    gap: var(--s-1);
    max-width: var(--measure);
    overflow-wrap: anywhere;
  }
  .decide {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--s-2) var(--s-4);
  }
  .buttons {
    display: flex;
    gap: var(--s-2);
  }
  .outcome {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    color: var(--text-2);
    min-width: 0;
    flex: 1 1 240px;
  }
  .more {
    display: grid;
    gap: var(--s-4);
  }
  .block {
    display: grid;
    gap: var(--s-1);
    max-width: var(--measure);
  }
  .label {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    color: var(--text-2);
  }
  .recorded {
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .rule > :global(.disclosure) {
    margin: 0 calc(-1 * var(--s-5));
    padding: 0 var(--s-5);
  }
  @media (max-width: 599px) {
    .rule {
      padding: var(--s-4) var(--s-4) 0;
    }
    .rule > :global(.disclosure) {
      margin: 0 calc(-1 * var(--s-4));
      padding: 0 var(--s-4);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .rule.busy .what,
    .rule.done .what {
      transition-duration: 100ms;
    }
  }
</style>
