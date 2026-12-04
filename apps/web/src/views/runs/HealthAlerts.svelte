<script lang="ts">
  import { pathOf, plural, relTime } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import { alertKindLabel, evidenceFacts, groupAlerts, isBrandAlert, severityTone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import type { HealthAlert } from "./types";

  let { c }: { c: RunsConsole } = $props();

  const health = $derived(c.health.data);
  const groups = $derived(groupAlerts(health?.alerts ?? []));
  const SEVERITY_LABEL: Record<string, string> = { critical: "Critical", warning: "Warning", info: "Info" };
  const MAX_FACTS = 6;
  /** Brand-owned findings show a few rows here; the rest fold away (Brand & rules has the detail). */
  const BRAND_PREVIEW = 3;

  const brandHref = $derived(router.href("brand"));
</script>

{#snippet brandItem(a: HealthAlert)}
  <li data-testid="health-alert" data-alert-id={a.id} data-kind={a.kind} data-severity={a.severity}>
    <span class="title">{a.title}</span>
    {#if a.kind === "cannibalization_cluster"}
      <span class="xsmall muted">Suggested primary <code>{pathOf(a.evidence.primaryUrl)}</code></span>
    {:else if a.kind === "offer_copy_contradiction"}
      <span class="xsmall muted">
        Offer copy stays locked in refreshes. One site-level fix goes to the {a.evidence.routeTo.replace(/_/g, " ")}.
      </span>
    {/if}
  </li>
{/snippet}

{#snippet alertTag(a: HealthAlert)}
  <Badge tone={severityTone(a.severity)}>{SEVERITY_LABEL[a.severity] ?? a.severity}</Badge>
{/snippet}

<Panel title="Health alerts" subtitle={health ? `${plural(health.alerts.length, "alert")}, most severe first` : undefined}>
  {#snippet actions()}
    {#if health}<span class="xsmall faint">Checked {relTime(health.checkedAt)}</span>{/if}
  {/snippet}

  {#if c.health.error && !health}
    <ErrorNotice error={c.health.error} retry={c.health.load} />
  {:else if !health}
    <Loading label="Loading health alerts" />
  {:else}
    {#if health.errors.length}
      <div class="check-errors" role="status">
        <p class="small"><strong>Some checks couldn't run.</strong> The alerts below may be incomplete.</p>
        <ul class="xsmall">
          {#each health.errors as e, i (i)}<li><code>{e}</code></li>{/each}
        </ul>
      </div>
    {/if}

    {#if groups.length === 0}
      <EmptyState title="No alerts">
        Every check passed: crawl freshness, GSC, failed runs and dead letters. New alerts arrive here live.
      </EmptyState>
    {:else}
      <div class="groups">
        {#each groups as g (g.kind)}
          <section class="group {severityTone(g.severity)}" aria-label={alertKindLabel(g.kind)}>
            {#if isBrandAlert(g.kind)}
              <header>
                {@render alertTag(g.alerts[0]!)}
                <h3>{alertKindLabel(g.kind)}</h3>
                {#if g.alerts.length > 1}<span class="num faint">{g.alerts.length}</span>{/if}
                <a class="to-brand small" href={brandHref}>Review in Brand & rules</a>
              </header>
              <ul class="compact">
                {#each g.alerts.slice(0, BRAND_PREVIEW) as a (a.id)}{@render brandItem(a)}{/each}
              </ul>
              {#if g.alerts.length > BRAND_PREVIEW}
                <details class="rest">
                  <summary class="small">{g.alerts.length - BRAND_PREVIEW} more {g.alerts.length - BRAND_PREVIEW === 1 ? "finding" : "findings"}</summary>
                  <ul class="compact">
                    {#each g.alerts.slice(BRAND_PREVIEW) as a (a.id)}{@render brandItem(a)}{/each}
                  </ul>
                </details>
              {/if}
              <p class="xsmall muted brand-note">Site-level content findings. The full evidence and the decision live in Brand & rules.</p>
            {:else}
              <ul class="full">
                {#each g.alerts as a (a.id)}
                  {@const facts = evidenceFacts(a.evidence)}
                  <li data-testid="health-alert" data-alert-id={a.id} data-kind={a.kind} data-severity={a.severity}>
                    <header>
                      {@render alertTag(a)}
                      <h3>{a.title}</h3>
                    </header>
                    <p class="small detail">{a.detail}</p>
                    <p class="xsmall faint"><code>{a.kind}</code>, detected {relTime(a.detectedAt)}</p>
                    {#if facts.length}
                      <dl class="facts">
                        {#each facts.slice(0, MAX_FACTS) as f, i (i)}
                          <dt>{f.label}</dt>
                          <dd>{f.value}</dd>
                        {/each}
                      </dl>
                      {#if facts.length > MAX_FACTS}
                        <details>
                          <summary class="xsmall">{facts.length - MAX_FACTS} more evidence fields</summary>
                          <dl class="facts">
                            {#each facts.slice(MAX_FACTS) as f, i (i)}
                              <dt>{f.label}</dt>
                              <dd>{f.value}</dd>
                            {/each}
                          </dl>
                        </details>
                      {/if}
                    {/if}
                    {#if a.recommendation}
                      <p class="action small"><span class="action-label">Suggested action</span> {a.recommendation}</p>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
        {/each}
      </div>
    {/if}
  {/if}
</Panel>

<style>
  .groups {
    display: grid;
    gap: var(--s-4);
  }
  .group {
    display: grid;
    gap: var(--s-2);
    padding-left: var(--s-3);
    border-left: 2px solid var(--hair-strong);
  }
  .group.bad {
    border-left-color: var(--bad);
  }
  .group.warn {
    border-left-color: var(--warn);
  }
  .group.info {
    border-left-color: var(--act-line);
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--s-2);
    flex-wrap: wrap;
  }
  h3 {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .to-brand {
    margin-left: auto;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .compact li {
    display: grid;
    gap: 1px;
    padding: 6px 0;
    border-bottom: 1px solid var(--hair);
  }
  .compact li:last-child {
    border-bottom: 0;
  }
  .compact .title {
    font-size: var(--t-sm);
  }
  .rest summary {
    cursor: pointer;
    color: var(--act);
    padding: 2px 0;
  }
  .brand-note {
    margin-top: -2px;
  }
  .full {
    display: grid;
    gap: var(--s-4);
  }
  .full li {
    display: grid;
    gap: var(--s-1);
  }
  .detail {
    color: var(--ink);
    max-width: 72ch;
  }
  .facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px var(--s-3);
    margin: var(--s-1) 0 0;
    font-size: var(--t-xs);
  }
  .facts dt {
    color: var(--graphite);
  }
  .facts dd {
    margin: 0;
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    margin-top: var(--s-1);
  }
  .action {
    margin-top: var(--s-1);
    padding: var(--s-2) var(--s-3);
    background: var(--act-tint);
    border-radius: var(--r-sm);
    color: var(--ink);
  }
  .action-label {
    display: block;
    font-size: var(--t-xs);
    font-weight: 600;
    color: var(--act);
  }
  .check-errors {
    margin-bottom: var(--s-3);
    padding: var(--s-2) var(--s-3);
    border: 1px solid var(--warn-line);
    background: var(--warn-tint);
    border-radius: var(--r-sm);
  }
  .check-errors ul {
    margin-top: var(--s-1);
  }
</style>
