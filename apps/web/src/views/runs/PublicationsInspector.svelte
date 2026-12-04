<script lang="ts">
  import { dateTime, duration, humanize, pathOf, plural, relTime, shortSha, truncate } from "$lib/format";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import EmptyState from "$lib/ui/EmptyState.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import Panel from "$lib/ui/Panel.svelte";
  import { publicationRefs, type Tone } from "./console";
  import type { RunsConsole } from "./runs-console.svelte";

  let { c }: { c: RunsConsole } = $props();

  const pubs = $derived(c.publications.data ?? null);
  const deliveries = $derived(c.deliveries.data?.items ?? null);
  const docs = $derived(c.documents.data?.items ?? null);
  const awaiting = $derived(c.runList.filter((r) => r.state === "awaiting_approval").length);

  const pubTone = (s: string): Tone => (s === "published" ? "ok" : s === "failed" ? "bad" : s === "rolled_back" ? "neutral" : "info");
  const codeTone = (code: number | null): Tone => (code === null ? "bad" : code >= 200 && code < 300 ? "ok" : code >= 400 ? "bad" : "warn");
  const adapterLabel = (t: string) => (t === "github_pr" ? "GitHub PR" : t === "webhook" ? "Webhook" : humanize(t));
</script>

<Panel title="Publications and webhook deliveries" subtitle="What reached the CMS, with the keys that make every publish idempotent.">
  <section aria-labelledby="pubs-h">
    <h3 id="pubs-h">Publications</h3>
    {#if c.publications.error && !pubs}
      <ErrorNotice error={c.publications.error} retry={c.publications.load} />
    {:else if !pubs || !c.runs.data}
      <Loading label="Loading publications" lines={2} />
    {:else if pubs.length === 0}
      <EmptyState title="Nothing published yet">
        {#if awaiting}
          {plural(awaiting, "run")} {awaiting === 1 ? "is" : "are"} waiting for approval. Approve hunks and publish from the
          <a href={router.href("inbox")}>approval inbox</a>; the commit, branch and idempotency key show up here.
        {:else}
          Publish an approved run from the <a href={router.href("inbox")}>approval inbox</a>; the commit, branch and idempotency key show up here.
        {/if}
      </EmptyState>
    {:else}
      <div class="scroll">
        <table class="data">
          <thead>
            <tr>
              <th>Page</th>
              <th>Adapter</th>
              <th>Status</th>
              <th>Idempotency key</th>
              <th>Commit</th>
              <th>Branch or PR</th>
              <th>Revert</th>
              <th>Published</th>
              <th>Rolled back</th>
            </tr>
          </thead>
          <tbody>
            {#each pubs as { run, publication: p } (p.id)}
              {@const refs = publicationRefs(p)}
              <tr data-testid="publication-item" data-publication-id={p.id} data-status={p.status} data-adapter={p.adapterType}>
                <td>
                  <code>{pathOf(run.page.url)}</code>
                  <button type="button" class="linkish xsmall block" onclick={() => c.selectRun(run.id)}>Run <span class="num">{run.id.slice(0, 8)}</span></button>
                </td>
                <td>
                  {adapterLabel(p.adapterType)}
                  {#if refs.mode}<span class="xsmall faint block">{refs.mode}</span>{/if}
                </td>
                <td>
                  <Badge tone={pubTone(p.status)}>{humanize(p.status)}</Badge>
                  {#if p.error}<span class="err block" title={p.error}>{truncate(p.error, 90)}</span>{/if}
                </td>
                <td><code class="xsmall key" title={p.idempotencyKey}>{truncate(p.idempotencyKey, 28)}</code></td>
                <td>
                  {#if refs.commitSha || refs.mergeSha}
                    <code class="num" title={refs.commitSha ?? undefined}>{shortSha(refs.commitSha ?? refs.mergeSha)}</code>
                    {#if refs.mergeSha && refs.commitSha}<span class="xsmall faint block">merge <code class="num" title={refs.mergeSha}>{shortSha(refs.mergeSha)}</code></span>{/if}
                  {:else if refs.deliveryRef}
                    <span class="xsmall muted">delivery</span> <code class="num" title={refs.deliveryRef}>{shortSha(refs.deliveryRef, 8)}</code>
                  {:else}—{/if}
                </td>
                <td>
                  {#if refs.prUrl}<ExternalLink href={refs.prUrl}>Pull request</ExternalLink>{/if}
                  {#if refs.branch}<code class="xsmall block">{refs.branch}</code>{/if}
                  {#if !refs.prUrl && !refs.branch}—{/if}
                </td>
                <td>
                  {#if refs.revertRef}
                    {#if /^https?:\/\//.test(refs.revertRef)}<ExternalLink href={refs.revertRef}>Revert PR</ExternalLink>
                    {:else}<code class="num" title={refs.revertRef}>{shortSha(refs.revertRef)}</code>{/if}
                  {:else}—{/if}
                </td>
                <td class="num">{dateTime(p.publishedAt ?? p.createdAt)}</td>
                <td class="num">{p.rolledBackAt ? dateTime(p.rolledBackAt) : "—"}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <section aria-labelledby="del-h">
    <h3 id="del-h">Webhook deliveries <span class="muted small">to the loopback receiver</span></h3>
    {#if c.deliveries.error && !deliveries}
      <ErrorNotice error={c.deliveries.error} retry={c.deliveries.load} />
    {:else if !deliveries}
      <Loading label="Loading webhook deliveries" lines={2} />
    {:else if deliveries.length === 0}
      <EmptyState title="No webhook deliveries yet">
        Deliveries appear when a run publishes or rolls back through the webhook adapter. Each one is signed, and the receiver logs
        its verification here.
      </EmptyState>
    {:else}
      <div class="scroll">
        <table class="data">
          <thead>
            <tr>
              <th>When</th>
              <th>Direction</th>
              <th>Event</th>
              <th class="r">Response</th>
              <th>Signature</th>
              <th>Idempotency key</th>
              <th class="r">Attempt</th>
              <th class="r">Latency</th>
            </tr>
          </thead>
          <tbody>
            {#each deliveries as d (d.id)}
              <tr data-testid="delivery-item" data-delivery-id={d.id} data-direction={d.direction} data-status-code={d.statusCode ?? ""}>
                <td class="num" title={dateTime(d.createdAt)}>{relTime(d.createdAt)}</td>
                <td>{humanize(d.direction)}</td>
                <td>
                  {humanize(d.event)}
                  {#if d.duplicate}<Badge tone="neutral" title="Already applied; acknowledged without re-applying">Duplicate</Badge>{/if}
                </td>
                <td class="r">
                  {#if d.statusCode !== null}<Badge tone={codeTone(d.statusCode)}><span class="num">{d.statusCode}</span></Badge>{:else}<Badge tone="bad">No response</Badge>{/if}
                  {#if d.error}<span class="err block" title={d.error}>{truncate(d.error, 80)}</span>{/if}
                </td>
                <td>
                  {#if d.signatureValid === true}<Badge tone="ok">Verified</Badge>
                  {:else if d.signatureValid === false}<Badge tone="bad">Invalid</Badge>
                  {:else}<span class="xsmall faint">{d.direction === "outbound" ? "Signed when sent" : "Not checked"}</span>{/if}
                </td>
                <td><code class="xsmall key" title={d.idempotencyKey}>{truncate(d.idempotencyKey, 28)}</code></td>
                <td class="r num">{d.attempt}</td>
                <td class="r num">{duration(d.latencyMs)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if docs && docs.length}
      <p class="xsmall muted docs">
        The receiver serves {plural(docs.length, "document")}:
        {#each docs.slice(0, 6) as doc, i (doc.path)}<code>{doc.path}</code>{doc.source === "rollback" ? " (restored)" : ""}{i < Math.min(docs.length, 6) - 1 ? ", " : ""}{/each}{docs.length > 6 ? ` and ${docs.length - 6} more` : ""}
      </p>
    {/if}
  </section>
</Panel>

<style>
  section {
    display: grid;
    gap: var(--s-2);
    min-width: 0;
  }
  section + section {
    margin-top: var(--s-5);
    padding-top: var(--s-4);
    border-top: 1px solid var(--hair);
  }
  h3 {
    font-size: var(--t-md);
  }
  .scroll {
    overflow-x: auto;
  }
  .block {
    display: block;
  }
  .key {
    overflow-wrap: anywhere;
  }
  .err {
    font-family: var(--font-mono);
    font-size: var(--t-xs);
    color: var(--bad);
    margin-top: 2px;
  }
  .docs {
    margin-top: var(--s-1);
  }
  .linkish {
    border: 0;
    background: none;
    padding: 0;
    color: var(--act);
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
    cursor: pointer;
  }
</style>
