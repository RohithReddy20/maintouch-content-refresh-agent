<script lang="ts">
  import { dateTime, int, pathOf, plural, relTime } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Badge from "$lib/ui/Badge.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { parseChangeNote, reasonLabel, stripHeadingMarks, versionDelta } from "./brand-format";
  import Quote from "./Quote.svelte";
  import Section from "./Section.svelte";
  import type { Brand, BrandVersions } from "./types";

  let { brand, versions }: { brand: Resource<Brand>; versions: Resource<BrandVersions> } = $props();

  let selectedId = $state<string | null>(null);

  const items = $derived(versions.data?.items ?? []);
  const active = $derived(items.find((v) => v.active) ?? null);
  const selected = $derived(items.find((v) => v.id === selectedId) ?? active);
  const viewingOld = $derived(!!selected && !!active && selected.id !== active.id);
  /** The profile document shown: the selected version's, else the active profile from GET /brand. */
  const doc = $derived(selected?.profile ?? brand.data?.profile.profile ?? null);
  const meta = $derived(brand.data?.profile ?? null);

  function previousOf(version: number) {
    return items.find((v) => v.version === version - 1) ?? null;
  }

  function jump(section: string) {
    document.getElementById(`brand-${section}`)?.scrollIntoView({ block: "start" });
  }

  function showRule(ruleId: string) {
    router.setQuery({ rule: ruleId });
    jump("rules");
  }
</script>

<Section
  id="profile"
  title="Brand profile"
  lede="What the drafter and the judge are told about the brand. Every accepted rule creates a new version; runs keep the version they started with."
>
  {#if versions.pending || brand.pending}
    <Loading label="Loading brand profile" lines={5} />
  {:else if (versions.error && !versions.data) || (brand.error && !brand.data)}
    <ErrorNotice
      error={versions.error ?? brand.error}
      retry={() => {
        versions.load();
        brand.load();
      }}
    />
  {:else}
    <div class="versions">
      <h3>Version history</h3>
      <ol class="vlist">
        {#each items as v (v.id)}
          {@const note = parseChangeNote(v.changeNote)}
          {@const delta = versionDelta(previousOf(v.version)?.counts, v.counts)}
          <li data-testid="brand-version" data-version={v.version} data-active={v.active} class:sel={items.length > 1 && selected?.id === v.id}>
            <button type="button" class="vbtn" aria-pressed={selected?.id === v.id} onclick={() => (selectedId = v.id)}>
              <span class="vname num">v{v.version}</span>
              {#if v.active}<Badge tone="ok">Active</Badge>{/if}
            </button>
            <div class="vbody small">
              <p class="muted" title={dateTime(v.createdAt)}>Created {relTime(v.createdAt)} · {dateTime(v.createdAt)}</p>
              {#if note}
                <p>
                  Accepted rule ({reasonLabel(note.reasonCode).toLowerCase()}):
                  <button type="button" class="link" onclick={() => showRule(note.ruleId)}>{note.text}</button>
                </p>
              {:else if v.changeNote}
                <p>{v.changeNote}</p>
              {:else if v.version === 1 || !previousOf(v.version)}
                <p>Extracted from the site{v.extractionModel ? ` by ${v.extractionModel}` : ""}.</p>
              {/if}
              {#if delta.length}<p class="delta">{delta.join(", ")}</p>{/if}
            </div>
          </li>
        {/each}
      </ol>
    </div>

    {#if doc}
      <div class="doc" aria-live="polite">
        {#if viewingOld && selected}
          <p class="old small">
            Viewing v{selected.version}, which is no longer active.
            <button type="button" class="link" onclick={() => (selectedId = null)}>Show the active version</button>
          </p>
        {/if}

        <div class="pos">
          <p class="label small muted">{doc.brandName} on {doc.domain}</p>
          <p class="prose positioning">{doc.positioning}</p>
        </div>

        <div class="two">
          <div class="part">
            <h3>Voice</h3>
            {#if doc.voice.toneDescriptors.length}
              <ul class="chips" aria-label="Tone">
                {#each doc.voice.toneDescriptors as t (t)}<li>{t}</li>{/each}
              </ul>
            {/if}
            <ol class="guides small">
              {#each doc.voice.guidelines as g, i (i)}<li>{g}</li>{/each}
            </ol>
          </div>
          <div class="part">
            <h3>Voice excerpts</h3>
            <div class="quotes">
              {#each doc.voice.excerpts as ex, i (i)}
                <Quote cite={ex.sourceUrl}>
                  {stripHeadingMarks(ex.excerpt)}
                  {#snippet meta()}<span>{ex.trait}</span>{/snippet}
                </Quote>
              {/each}
            </div>
          </div>
        </div>

        <div class="part">
          <h3>Ideal customer</h3>
          <p class="prose">{doc.icp.summary}</p>
          <div class="three small">
            <div>
              <p class="label muted">Roles</p>
              <ul>{#each doc.icp.roles as r (r)}<li>{r}</li>{/each}</ul>
            </div>
            <div>
              <p class="label muted">Company types</p>
              <ul>{#each doc.icp.companyTypes as c (c)}<li>{c}</li>{/each}</ul>
            </div>
            <div>
              <p class="label muted">Pain points</p>
              <ul>{#each doc.icp.painPoints as p (p)}<li>{p}</li>{/each}</ul>
            </div>
          </div>
        </div>

        <div class="two">
          <div class="part">
            <h3>Allowed claims <span class="num muted">{int(doc.allowedClaims.length)}</span></h3>
            <p class="small muted">Claims the site itself makes. The drafter may repeat them.</p>
            <ul class="small claims">{#each doc.allowedClaims as c (c)}<li>{c}</li>{/each}</ul>
          </div>
          <div class="part">
            <h3>Competitor framing</h3>
            <ul class="small claims">{#each doc.competitorFraming as c (c)}<li>{c}</li>{/each}</ul>
            <p class="small">
              <span class="muted">Competitors named in the profile:</span>
              {#if doc.competitors.length}{doc.competitors.join(", ")}{:else}none{/if}
            </p>
            <p class="small muted">
              {plural(doc.bannedClaims.length, "banned claim")}, {plural(doc.lockedPages.length, "locked page")} and
              {plural(doc.lockedSections.length, "locked section")} are listed under
              <button type="button" class="link" onclick={() => jump("locks")}>Locks and guardrails</button>.
            </p>
          </div>
        </div>

        {#if meta && !viewingOld}
          <details class="small">
            <summary>
              Extracted from {plural(meta.sourcePageUrls.length, "page")}{meta.extractionModel ? ` by ${meta.extractionModel}` : ""}
            </summary>
            <ul class="sources">
              {#each meta.sourcePageUrls as u (u)}<li><ExternalLink href={u}>{pathOf(u)}</ExternalLink></li>{/each}
            </ul>
          </details>
        {/if}
      </div>
    {/if}
  {/if}
</Section>

<style>
  h3 {
    font-size: var(--t-md);
    margin-bottom: var(--s-2);
  }
  .versions {
    display: grid;
  }
  .vlist {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--hair);
  }
  .vlist li {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: var(--s-4);
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--hair);
  }
  .vbtn {
    display: inline-flex;
    gap: var(--s-2);
    align-items: center;
    align-self: start;
    border: 1px solid transparent;
    background: transparent;
    padding: 2px 6px;
    margin-left: -6px;
    border-radius: var(--r-sm);
    cursor: pointer;
    color: var(--ink);
  }
  .vbtn:hover {
    background: var(--wash);
  }
  li.sel .vbtn {
    border-color: var(--hair-strong);
    background: var(--card);
  }
  .vname {
    font-size: var(--t-md);
    font-weight: 600;
  }
  .vbody {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .delta {
    color: var(--graphite);
  }
  .link {
    border: 0;
    background: transparent;
    padding: 0;
    color: var(--act);
    cursor: pointer;
    text-align: left;
    text-decoration: underline;
    text-decoration-color: var(--act-line);
    text-underline-offset: 2px;
    font-size: inherit;
  }
  .doc {
    display: grid;
    gap: var(--s-6);
  }
  .old {
    padding: var(--s-2) var(--s-3);
    background: var(--wash);
    border-radius: var(--r-sm);
  }
  .label {
    margin-bottom: 2px;
  }
  .positioning {
    font-size: var(--t-lg);
  }
  .two {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-6);
  }
  .three {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--s-5);
    margin-top: var(--s-3);
  }
  .three ul,
  .claims,
  .guides {
    margin: 0;
    padding-left: 1.1em;
    display: grid;
    gap: 3px;
  }
  .part {
    min-width: 0;
  }
  .chips {
    list-style: none;
    margin: 0 0 var(--s-3);
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1);
  }
  .chips li {
    font-size: var(--t-xs);
    padding: 1px 8px;
    border: 1px solid var(--hair-strong);
    border-radius: 999px;
    background: var(--card);
  }
  .quotes {
    display: grid;
    gap: var(--s-3);
  }
  details summary {
    cursor: pointer;
    color: var(--act);
    width: fit-content;
  }
  .sources {
    list-style: none;
    padding: 0;
    margin: var(--s-2) 0 0;
    columns: 3 200px;
    column-gap: var(--s-5);
  }
  .sources li {
    break-inside: avoid;
    padding: 1px 0;
  }
  @media (max-width: 960px) {
    .two,
    .three {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
