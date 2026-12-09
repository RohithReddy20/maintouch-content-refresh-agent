<script lang="ts">
  import { pathOf, plural, relTime, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import {
    alertFixView,
    clip,
    alertImpact,
    alertKindLabel,
    evidenceFacts,
    groupAlerts,
    isBrandAlert,
    severityTone,
    severityWord,
    statusTone,
    type AlertGroup,
  } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";
  import type { HealthAlert } from "./types";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const health = $derived(c.health.data);
  const groups = $derived(groupAlerts(health?.alerts ?? []));
  const STATUS_WORD: Record<string, string> = { ok: "Healthy", degraded: "Degraded", critical: "Critical" };
  /** Site findings show a few rows here; the rest fold away (Brand & rules has the evidence and the decision). */
  const BRAND_PREVIEW = 3;

  const counts = $derived.by(() => {
    const n = { critical: 0, warning: 0, info: 0 };
    for (const a of health?.alerts ?? []) if (a.severity in n) n[a.severity as keyof typeof n]++;
    return n;
  });
  const countWords = $derived(
    [
      counts.critical ? `${counts.critical} critical` : null,
      counts.warning ? plural(counts.warning, "warning") : null,
      counts.info ? `${counts.info} info` : null,
    ].filter((x): x is string => x !== null),
  );

  /** Brand-owned groups read as one block; every other alert is its own block. */
  type Block = { key: string; group: AlertGroup<HealthAlert> } | { key: string; alert: HealthAlert };
  const blocks = $derived(
    groups.flatMap((g): Block[] => (isBrandAlert(g.kind) ? [{ key: g.kind, group: g }] : g.alerts.map((a) => ({ key: a.id, alert: a })))),
  );

  /** Detection time is worth showing only when it isn't simply this check (site findings are recomputed each check). */
  function detectedLabel(at: string): string | null {
    const checked = health ? Date.parse(health.checkedAt) : NaN;
    const t = Date.parse(at);
    return Number.isFinite(t) && Number.isFinite(checked) && checked - t > 60_000 ? `since ${relTime(at)}` : null;
  }

  function brandFix(kind: string): string {
    return kind === "offer_copy_contradiction"
      ? "Send one site-level fix to the pricing owner. Refreshes leave the offer copy alone until then."
      : "Keep one page per topic, merge the others into it and redirect them.";
  }

  /** Jump to a section of this view without animation (R1): the crawl trigger or the dead-letter table. */
  function jumpTo(id: string) {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    el.focus({ preventScroll: true });
  }
</script>

{#snippet severity(s: string)}
  <span class="r-state sev"><StatusMark tone={severityTone(s)} />{severityWord(s)}</span>
{/snippet}

{#snippet fixLink(kind: string)}
  {@const fix = alertFixView(kind)}
  {#if fix}<a href={router.href(fix.view)}>{fix.label}</a>{/if}
{/snippet}

{#snippet brandItem(a: HealthAlert)}
  <li data-testid="health-alert" data-alert-id={a.id} data-kind={a.kind} data-severity={a.severity}>
    <span>{a.title}</span>
    {#if a.kind === "cannibalization_cluster"}
      <span class="r-note">Suggested page to keep: {pathOf(a.evidence.primaryUrl)}, {a.evidence.primaryBasis.replace(/\s*\(.*\)$/, "")}.</span>
    {/if}
  </li>
{/snippet}

<section class="r-section" aria-labelledby="{uid}-h">
  <header class="r-head">
    <h2 id="{uid}-h">Alerts</h2>
    {#if health}
      <span class="r-tools"><span class="r-state"><StatusMark tone={statusTone(health.status)} />{STATUS_WORD[health.status] ?? health.status}</span></span>
      <p class="r-sub">
        {#if health.alerts.length}{plural(health.alerts.length, "alert")}: {countWords.join(" and ")}. Most severe first.{:else}Every check passed.{/if}
      </p>
    {/if}
  </header>

  {#if c.health.error && !health}
    <ErrorNotice error={c.health.error} retry={c.health.load} />
  {:else if !health}
    <div class="r-surface pad"><Loading label="Loading alerts" /></div>
  {:else}
    {#if health.errors.length}
      <div class="check-errors r-surface" role="status">
        <p class="r-state"><StatusMark tone="review" />Some checks couldn't run, so this list may be incomplete.</p>
        <ul class="r-note">
          {#each health.errors as e, i (i)}<li><code>{e}</code></li>{/each}
        </ul>
      </div>
    {/if}

    {#if blocks.length === 0}
      <div class="r-surface">
        <EmptyState title="No alerts">
          Crawl freshness, Search Console, failed runs and dead letters all passed. New alerts appear here as soon as a check fails.
        </EmptyState>
      </div>
    {:else}
      <ol class="alerts r-surface">
        {#each blocks as b (b.key)}
          {#if "group" in b}
            {@const g = b.group}
            {@const first = g.alerts[0]!}
            {@const single = g.alerts.length === 1}
            {@const impact = alertImpact(first, g.alerts.length)}
            <li
              class="alert"
              data-testid={single ? "health-alert" : undefined}
              data-alert-id={single ? first.id : undefined}
              data-kind={single ? first.kind : undefined}
              data-severity={single ? first.severity : undefined}
            >
              <div class="top">
                {@render severity(g.severity)}
                {#if detectedLabel(first.detectedAt)}<span class="r-note">{detectedLabel(first.detectedAt)}</span>{/if}
              </div>
              <h3>{single ? first.title : `${g.alerts.length} ${alertKindLabel(g.kind).toLowerCase()}`}</h3>
              <dl class="pif">
                <dt>Problem</dt>
                <dd>
                  {#if single}
                    {clip(first.detail, 300)}
                  {:else}
                    <ul class="findings">
                      {#each g.alerts.slice(0, BRAND_PREVIEW) as a (a.id)}{@render brandItem(a)}{/each}
                    </ul>
                    {#if g.alerts.length > BRAND_PREVIEW}
                      <Disclosure title="{g.alerts.length - BRAND_PREVIEW} more {alertKindLabel(g.kind).toLowerCase()}">
                        <ul class="findings">
                          {#each g.alerts.slice(BRAND_PREVIEW) as a (a.id)}{@render brandItem(a)}{/each}
                        </ul>
                      </Disclosure>
                    {/if}
                  {/if}
                </dd>
                {#if impact}
                  <dt>Impact</dt>
                  <dd>{impact}</dd>
                {/if}
                <dt>Fix</dt>
                <dd>
                  {brandFix(g.kind)}
                  <span class="fix-link">{@render fixLink(g.kind)}</span>
                </dd>
              </dl>
            </li>
          {:else}
            {@const a = b.alert}
            {@const facts = evidenceFacts(a.evidence)}
            {@const impact = alertImpact(a)}
            <li class="alert" data-testid="health-alert" data-alert-id={a.id} data-kind={a.kind} data-severity={a.severity}>
              <div class="top">
                {@render severity(a.severity)}
                {#if detectedLabel(a.detectedAt)}<span class="r-note">{detectedLabel(a.detectedAt)}</span>{/if}
              </div>
              <h3>{a.title}</h3>
              <dl class="pif">
                <dt>Problem</dt>
                <dd>{a.detail}</dd>
                {#if impact}
                  <dt>Impact</dt>
                  <dd>{impact}</dd>
                {/if}
                <dt>Fix</dt>
                <dd>
                  {a.recommendation}
                  {#if a.kind === "crawl_stale"}
                    <span class="fix-link"><button type="button" class="linkish" onclick={() => jumpTo("runs-crawl-trigger")}>Go to the crawl trigger</button></span>
                  {:else if a.kind === "jobs_dead_lettered" && c.reliability.data?.deadLetters?.length}
                    <span class="fix-link"><button type="button" class="linkish" onclick={() => jumpTo("runs-dead-letters")}>See the dead-lettered jobs</button></span>
                  {:else}
                    <span class="fix-link">{@render fixLink(a.kind)}</span>
                  {/if}
                </dd>
              </dl>
              {#if a.kind === "runs_failed" && a.evidence.failures.length}
                <ul class="failures">
                  {#each a.evidence.failures as f (f.runId)}
                    <li>
                      <span class="pth">{pathOf(f.url)}</span>
                      <span class="r-err">{truncate(f.error ?? "No error recorded", 160)}</span>
                      <button type="button" class="linkish" onclick={() => c.selectRun(f.runId)}>Open its steps</button>
                    </li>
                  {/each}
                </ul>
              {:else if facts.length}
                <Disclosure title="Evidence">
                  {#snippet summary()}{plural(facts.length, "field")}{/snippet}
                  <dl class="facts">
                    {#each facts as f, i (i)}
                      <dt>{f.label}</dt>
                      <dd class="num">{f.value}</dd>
                    {/each}
                  </dl>
                </Disclosure>
              {/if}
            </li>
          {/if}
        {/each}
      </ol>
    {/if}
  {/if}
</section>

<style>
  .pad {
    padding: 0 var(--s-4);
  }
  .alerts {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .alert {
    display: grid;
    gap: var(--s-2);
    padding: var(--s-4) var(--s-5);
    border-top: 1px solid var(--line);
  }
  .alert:first-child {
    border-top: 0;
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--s-1) var(--s-3);
  }
  .sev {
    font-size: var(--t-meta);
  }
  h3 {
    font-size: var(--t-ui);
    font-weight: 600;
    max-width: var(--measure);
  }
  .pif {
    display: grid;
    grid-template-columns: 4.5rem minmax(0, 1fr);
    gap: var(--s-1) var(--s-3);
    margin: 0;
    max-width: var(--measure);
  }
  .pif dt {
    font-size: var(--t-meta);
    color: var(--text-2);
    padding-top: 2px;
  }
  .pif dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .fix-link {
    display: block;
    margin-top: var(--s-1);
  }
  .fix-link:empty {
    display: none;
  }
  .findings {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .findings li {
    display: grid;
    gap: 2px;
    padding: var(--s-2) 0;
    border-top: 1px solid var(--line);
  }
  .findings li:first-child {
    border-top: 0;
    padding-top: 0;
  }
  .failures {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-2);
    max-width: var(--measure);
  }
  .failures li {
    display: grid;
    gap: 2px;
    padding-top: var(--s-2);
    border-top: 1px solid var(--line);
  }
  .pth {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .facts {
    display: grid;
    grid-template-columns: minmax(6rem, max-content) minmax(0, 1fr);
    gap: var(--s-1) var(--s-3);
    margin: 0;
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .facts dt {
    color: var(--text-2);
  }
  .facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .check-errors {
    display: grid;
    gap: var(--s-1);
    padding: var(--s-3) var(--s-4);
  }
  .check-errors ul {
    margin: 0;
    padding-left: var(--s-5);
  }
  @media (max-width: 599px) {
    .alert {
      padding: var(--s-4);
    }
    .pif {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
    }
    .pif dd + dt {
      margin-top: var(--s-2);
    }
  }
</style>
