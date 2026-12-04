<script lang="ts">
  import type { Publication } from "$lib/api";
  import { dateTime, shortSha } from "$lib/format";
  import Badge from "$lib/ui/Badge.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import { publicationRefs } from "./logic";

  /** This run's publications, newest first, with the adapter's references. */
  let { publications }: { publications: Publication[] } = $props();

  const TONE = { published: "ok", failed: "bad", rolled_back: "warn", pending: "neutral" } as const;
  const LABEL = { published: "Published", failed: "Failed", rolled_back: "Rolled back", pending: "Publishing" } as const;
</script>

<section aria-labelledby="pubs-h" class="pubs">
  <h2 id="pubs-h">Publications</h2>
  <table class="data">
    <thead>
      <tr><th>Status</th><th>Adapter</th><th>Reference</th><th>Published</th><th>Rollback</th></tr>
    </thead>
    <tbody>
      {#each publications as p (p.id)}
        {@const r = publicationRefs(p)}
        <tr>
          <td><Badge tone={TONE[p.status]}>{LABEL[p.status]}</Badge></td>
          <td>{p.adapterType === "github_pr" ? `GitHub PR${r.mode ? ` (${r.mode})` : ""}` : "Webhook"}</td>
          <td class="num">
            {#if r.prUrl}<ExternalLink href={r.prUrl}>PR #{r.prNumber ?? ""}</ExternalLink>
            {:else if r.mergeSha}merge {shortSha(r.mergeSha)}{#if r.branch}<span class="faint">{" · "}{r.branch}</span>{/if}
            {:else if r.deliveryId}delivery {r.deliveryId}
            {:else}{p.externalRef ?? "—"}{/if}
            {#if p.error}<span class="bad-text">{" "}{p.error}</span>{/if}
          </td>
          <td class="num">{dateTime(p.publishedAt)}</td>
          <td class="num">
            {#if p.rolledBackAt}{dateTime(p.rolledBackAt)}{#if r.revertSha}<span class="faint">{" · revert "}{shortSha(r.revertSha)}</span>{:else if p.rollbackRef}<span class="faint">{" · "}{p.rollbackRef}</span>{/if}{:else}—{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</section>

<style>
  .pubs {
    display: grid;
    gap: var(--s-2);
  }
  h2 {
    font-size: var(--t-md);
  }
  .bad-text {
    color: var(--bad);
  }
</style>
