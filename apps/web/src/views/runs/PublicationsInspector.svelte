<script lang="ts">
  import { dateTime, duration, humanize, pathOf, plural, relTime, shortSha, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { publicationRefs, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";
  import StatusMark from "./StatusMark.svelte";

  let { c }: { c: RunsConsole } = $props();
  const uid = $props.id();

  const pubs = $derived(c.publications.data ?? null);
  const deliveries = $derived(c.deliveries.data?.items ?? null);
  const docs = $derived(c.documents.data?.items ?? null);
  const awaiting = $derived(c.runList.filter((r) => r.state === "awaiting_approval").length);

  const pubTone = (s: string): Tone => (s === "published" ? "ok" : s === "failed" ? "bad" : s === "rolled_back" ? "idle" : "ink");
  const codeTone = (code: number | null): Tone => (code === null || code >= 400 ? "bad" : code >= 200 && code < 300 ? "ok" : "review");
  const adapterLabel = (t: string) => (t === "github_pr" ? "GitHub PR" : t === "webhook" ? "Webhook" : humanize(t));
</script>

<section class="r-section" aria-labelledby="{uid}-h">
  <header class="r-head">
    <h2 id="{uid}-h">Publications and deliveries</h2>
    <p class="r-sub">What reached the CMS, with the idempotency key that makes each publish safe to retry.</p>
  </header>

  <div class="r-surface">
    <section class="part" aria-labelledby="{uid}-pubs">
      <h3 id="{uid}-pubs">Publications</h3>
      {#if c.publications.error && !pubs}
        <ErrorNotice error={c.publications.error} retry={c.publications.load} />
      {:else if !pubs || !c.runs.data}
        <Loading label="Loading publications" lines={2} />
      {:else if pubs.length === 0}
        <p class="empty">
          Nothing published yet.
          {#if awaiting}
            {plural(awaiting, "run")} {awaiting === 1 ? "waits" : "wait"} for your approval:
            <a href={router.href("inbox")}>approve and publish from the inbox</a>. The commit, branch and idempotency key then show up here.
          {:else}
            Publish an approved run from the <a href={router.href("inbox")}>inbox</a>. The commit, branch and idempotency key then show up here.
          {/if}
        </p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-scroll" tabindex="0" role="region" aria-label="Publications">
          <table class="data stack">
            <thead>
              <tr>
                <th>Page</th>
                <th>Status</th>
                <th>Adapter</th>
                <th>Commit or delivery</th>
                <th>Branch or PR</th>
                <th>Revert</th>
                <th>Published</th>
                <th>Rolled back</th>
                <th>Idempotency key</th>
              </tr>
            </thead>
            <tbody>
              {#each pubs as { run, publication: p } (p.id)}
                {@const refs = publicationRefs(p)}
                <tr data-testid="publication-item" data-publication-id={p.id} data-status={p.status} data-adapter={p.adapterType}>
                  <td class="lead">
                    <span class="cell">
                      <span class="strong pth">{pathOf(run.page.url)}</span>
                      <button type="button" class="linkish meta" onclick={() => c.selectRun(run.id)}>Open run <code>{run.id.slice(0, 8)}</code></button>
                    </span>
                  </td>
                  <td data-label="Status">
                    <span class="cell">
                      <span class="r-state"><StatusMark tone={pubTone(p.status)} />{humanize(p.status)}</span>
                      {#if p.error}<span class="r-err meta" title={p.error}>{truncate(p.error, 120)}</span>{/if}
                    </span>
                  </td>
                  <td data-label="Adapter">
                    <span class="cell">{adapterLabel(p.adapterType)}{#if refs.mode}<span class="meta muted">{refs.mode}</span>{/if}</span>
                  </td>
                  <td data-label="Commit or delivery">
                    <span class="cell">
                      {#if refs.commitSha || refs.mergeSha}
                        <code title={refs.commitSha ?? undefined}>{shortSha(refs.commitSha ?? refs.mergeSha)}</code>
                        {#if refs.mergeSha && refs.commitSha}<span class="meta muted">merge <code title={refs.mergeSha}>{shortSha(refs.mergeSha)}</code></span>{/if}
                      {:else if refs.deliveryRef}
                        <span>delivery <code title={refs.deliveryRef}>{shortSha(refs.deliveryRef, 8)}</code></span>
                      {:else}—{/if}
                    </span>
                  </td>
                  <td data-label="Branch or PR">
                    <span class="cell">
                      {#if refs.prUrl}<ExternalLink href={refs.prUrl}>Pull request</ExternalLink>{/if}
                      {#if refs.branch}<code class="meta">{refs.branch}</code>{/if}
                      {#if !refs.prUrl && !refs.branch}—{/if}
                    </span>
                  </td>
                  <td data-label="Revert">
                    {#if refs.revertRef}
                      {#if /^https?:\/\//.test(refs.revertRef)}<ExternalLink href={refs.revertRef}>Revert PR</ExternalLink>
                      {:else}<code title={refs.revertRef}>{shortSha(refs.revertRef)}</code>{/if}
                    {:else}—{/if}
                  </td>
                  <td class="num nowrap" data-label="Published">{dateTime(p.publishedAt ?? p.createdAt)}</td>
                  <td class="num nowrap" data-label="Rolled back">{p.rolledBackAt ? dateTime(p.rolledBackAt) : "—"}</td>
                  <td data-label="Idempotency key"><code class="key meta" title={p.idempotencyKey}>{truncate(p.idempotencyKey, 28)}</code></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <section class="part" aria-labelledby="{uid}-del">
      <h3 id="{uid}-del">Webhook deliveries</h3>
      {#if c.deliveries.error && !deliveries}
        <ErrorNotice error={c.deliveries.error} retry={c.deliveries.load} />
      {:else if !deliveries}
        <Loading label="Loading webhook deliveries" lines={2} />
      {:else if deliveries.length === 0}
        <p class="empty">
          No webhook deliveries yet. They appear when a run publishes or rolls back through the webhook adapter; each one is signed, and the
          receiver's signature check shows here.
        </p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-scroll" tabindex="0" role="region" aria-label="Webhook deliveries">
          <table class="data stack">
            <thead>
              <tr>
                <th>Event</th>
                <th>Direction</th>
                <th>Response</th>
                <th>Signature</th>
                <th class="r">Attempt</th>
                <th class="r">Latency</th>
                <th>When</th>
                <th>Idempotency key</th>
              </tr>
            </thead>
            <tbody>
              {#each deliveries as d (d.id)}
                <tr data-testid="delivery-item" data-delivery-id={d.id} data-direction={d.direction} data-status-code={d.statusCode ?? ""}>
                  <td class="lead">
                    <span class="cell">
                      <span class="strong">{humanize(d.event)}</span>
                      {#if d.duplicate}<span class="meta muted" title="Already applied; acknowledged without applying it again">Duplicate, already applied</span>{/if}
                    </span>
                  </td>
                  <td data-label="Direction">{humanize(d.direction)}</td>
                  <td data-label="Response">
                    <span class="cell">
                      <span class="r-state"
                        ><StatusMark tone={codeTone(d.statusCode)} /><span class="num">{d.statusCode !== null ? `HTTP ${d.statusCode}` : "No response"}</span></span
                      >
                      {#if d.error}<span class="r-err meta" title={d.error}>{truncate(d.error, 100)}</span>{/if}
                    </span>
                  </td>
                  <td data-label="Signature">
                    {#if d.signatureValid === true}<span class="r-state"><StatusMark tone="ok" />Verified</span>
                    {:else if d.signatureValid === false}<span class="r-state"><StatusMark tone="bad" />Invalid</span>
                    {:else}<span class="muted">{d.direction === "outbound" ? "Signed when sent" : "Not checked"}</span>{/if}
                  </td>
                  <td class="r num" data-label="Attempt">{d.attempt}</td>
                  <td class="r num" data-label="Latency">{duration(d.latencyMs)}</td>
                  <td class="num nowrap" data-label="When" title={dateTime(d.createdAt)}>{relTime(d.createdAt)}</td>
                  <td data-label="Idempotency key"><code class="key meta" title={d.idempotencyKey}>{truncate(d.idempotencyKey, 28)}</code></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      {#if docs && docs.length}
        <p class="r-note docs">
          The loopback receiver serves {plural(docs.length, "document")}:
          {#each docs.slice(0, 6) as doc, i (doc.path)}{doc.path}{doc.source === "rollback" ? " (restored)" : ""}{i < Math.min(docs.length, 6) - 1 ? ", " : ""}{/each}{docs.length > 6
            ? ` and ${docs.length - 6} more`
            : ""}.
        </p>
      {/if}
    </section>
  </div>
</section>

<style>
  .part {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
    padding: var(--s-4) 0;
  }
  .part + .part {
    border-top: 1px solid var(--line);
  }
  .part > h3,
  .part > .empty,
  .part > .docs,
  .part > :global(.loading),
  .part > :global(.error) {
    margin-left: var(--s-4);
    margin-right: var(--s-4);
  }
  h3 {
    font-size: var(--t-ui);
  }
  .empty {
    color: var(--text-2);
    max-width: var(--measure);
  }
  .cell {
    display: grid;
    justify-items: start;
    gap: 2px;
  }
  .strong {
    font-weight: 500;
  }
  .meta {
    font-size: var(--t-meta);
    line-height: var(--lh-meta);
  }
  .pth {
    overflow-wrap: anywhere;
  }
  .key {
    overflow-wrap: anywhere;
  }
  .nowrap {
    white-space: nowrap;
  }
  table :global(th:first-child),
  table :global(td:first-child) {
    padding-left: var(--s-4);
  }
  @media (max-width: 599px) {
    table :global(td:first-child) {
      padding-left: 0;
    }
    .nowrap {
      white-space: normal;
    }
  }
</style>
