<script lang="ts">
  import { dateTime, int, pathOf, plural, relTime } from "$lib/format";
  import type { Resource } from "$lib/resource.svelte";
  import { router } from "$lib/router.svelte";
  import Disclosure from "$lib/ui/Disclosure.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import ExternalLink from "$lib/ui/ExternalLink.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { parseChangeNote, reasonLabel, stripHeadingMarks, versionDelta } from "./brand-format";
  import Quote from "./Quote.svelte";
  import Section from "./Section.svelte";
  import StatusMark from "./StatusMark.svelte";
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
  lede="What the drafter and the judge are told about the brand. Each accepted rule makes a new version; a run keeps the version it started with."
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
      <h3>Versions</h3>
      <ol>
        {#each items as v (v.id)}
          {@const note = parseChangeNote(v.changeNote)}
          {@const delta = versionDelta(previousOf(v.version)?.counts, v.counts)}
          <li data-testid="brand-version" data-version={v.version} data-active={v.active} class:sel={items.length > 1 && selected?.id === v.id}>
            <button type="button" class="vbtn" aria-pressed={selected?.id === v.id} onclick={() => (selectedId = v.id)}>
              <span class="vname num">v{v.version}</span>
            </button>
            <div class="vbody">
              <p class="vmeta">
                {#if v.active}<StatusMark tone="ok">Active</StatusMark>{/if}
                <span class="muted" title={dateTime(v.createdAt)}>Created {relTime(v.createdAt)}</span>
              </p>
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
              {#if delta.length}<p class="muted">{delta.join(", ")}</p>{/if}
            </div>
          </li>
        {/each}
      </ol>
    </div>

    {#if doc}
      <div class="doc" aria-live="polite">
        {#if viewingOld && selected}
          <p class="old">
            Showing v{selected.version}, which is no longer active.
            <button type="button" class="link" onclick={() => (selectedId = null)}>Show the active version</button>
          </p>
        {/if}

        <div class="part">
          <h3>Positioning <span class="muted">{doc.brandName} on {doc.domain}</span></h3>
          <p class="prose">{doc.positioning}</p>
        </div>

        <div class="part">
          <h3>Voice</h3>
          {#if doc.voice.toneDescriptors.length}
            <ul class="chips" aria-label="Tone">
              {#each doc.voice.toneDescriptors as t (t)}<li>{t}</li>{/each}
            </ul>
          {/if}
          <ol class="guides">
            {#each doc.voice.guidelines as g, i (i)}<li>{g}</li>{/each}
          </ol>
        </div>

        <div class="folds">
          <Disclosure title="Claims the agent may repeat">
            {#snippet summary()}{plural(doc.allowedClaims.length, "claim")} the site itself makes{/snippet}
            <ul class="claims">{#each doc.allowedClaims as c (c)}<li>{c}</li>{/each}</ul>
          </Disclosure>
          <Disclosure title="How competitors are framed">
            {#snippet summary()}{plural(doc.competitorFraming.length, "rule")}{/snippet}
            <ul class="claims">{#each doc.competitorFraming as c (c)}<li>{c}</li>{/each}</ul>
            <p class="after">
              <span class="muted">Competitors named in the profile:</span>
              {#if doc.competitors.length}{doc.competitors.join(", ")}{:else}none{/if}.
            </p>
            <p class="after muted">
              {plural(doc.bannedClaims.length, "banned claim")}, {plural(doc.lockedPages.length, "locked page")} and
              {plural(doc.lockedSections.length, "locked section")} are listed under
              <button type="button" class="link" onclick={() => jump("locks")}>Locks and banned claims</button>.
            </p>
          </Disclosure>
          <Disclosure title="Ideal customer">
            {#snippet summary()}{plural(doc.icp.roles.length, "role")}, {plural(doc.icp.painPoints.length, "pain point")}{/snippet}
            <p class="prose">{doc.icp.summary}</p>
            <div class="three">
              <div>
                <h4>Roles</h4>
                <ul>{#each doc.icp.roles as r (r)}<li>{r}</li>{/each}</ul>
              </div>
              <div>
                <h4>Company types</h4>
                <ul>{#each doc.icp.companyTypes as c (c)}<li>{c}</li>{/each}</ul>
              </div>
              <div>
                <h4>Pain points</h4>
                <ul>{#each doc.icp.painPoints as p (p)}<li>{p}</li>{/each}</ul>
              </div>
            </div>
          </Disclosure>
          <Disclosure title="Voice excerpts from the site">
            {#snippet summary()}{plural(doc.voice.excerpts.length, "excerpt")}{/snippet}
            <div class="quotes">
              {#each doc.voice.excerpts as ex, i (i)}
                <Quote cite={ex.sourceUrl}>
                  {stripHeadingMarks(ex.excerpt)}
                  {#snippet meta()}<span>{ex.trait}</span>{/snippet}
                </Quote>
              {/each}
            </div>
          </Disclosure>
          {#if meta && !viewingOld}
            <Disclosure title="Where the profile came from">
              {#snippet summary()}{plural(meta.sourcePageUrls.length, "page")}{meta.extractionModel ? `, read by ${meta.extractionModel}` : ""}{/snippet}
              <ul class="sources">
                {#each meta.sourcePageUrls as u (u)}<li><ExternalLink href={u}>{pathOf(u)}</ExternalLink></li>{/each}
              </ul>
            </Disclosure>
          {/if}
        </div>
      </div>
    {/if}
  {/if}
</Section>

<style>
  h3 {
    font-size: var(--t-ui);
    font-weight: 600;
    margin-bottom: var(--s-2);
  }
  h3 .muted {
    font-weight: 400;
    margin-left: var(--s-1);
  }
  h4 {
    font-size: var(--t-meta);
    font-weight: 500;
    color: var(--text-2);
    margin-bottom: var(--s-1);
  }
  .versions ol {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line);
  }
  .versions li {
    display: grid;
    grid-template-columns: 64px minmax(0, 1fr);
    gap: var(--s-4);
    padding: var(--s-3) 0;
    border-bottom: 1px solid var(--line);
  }
  .vbtn {
    align-self: start;
    min-height: 32px;
    min-width: 44px;
    padding: 0 var(--s-2);
    margin-left: calc(-1 * var(--s-2));
    border: 1px solid transparent;
    border-radius: var(--r-1);
    background: transparent;
    color: var(--ink);
    text-align: left;
    transition: background-color var(--d-hover) var(--ease-out);
  }
  @media (hover: hover) and (pointer: fine) {
    .vbtn:hover {
      background: var(--wash);
    }
  }
  @media (pointer: coarse) {
    .vbtn {
      min-height: 44px;
    }
  }
  li.sel .vbtn {
    border-color: var(--line-strong);
    background: var(--surface);
  }
  .vname {
    font-size: var(--t-read);
    font-weight: 600;
  }
  .vbody {
    display: grid;
    gap: 2px;
    min-width: 0;
    padding-top: 6px;
  }
  .vmeta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--s-1) var(--s-3);
    align-items: baseline;
  }
  .link {
    border: 0;
    background: transparent;
    padding: 0;
    color: var(--ink);
    text-align: left;
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
    font-size: inherit;
  }
  @media (hover: hover) and (pointer: fine) {
    .link:hover {
      text-decoration-color: var(--ink);
    }
  }
  .doc {
    display: grid;
    gap: var(--s-6);
  }
  .old {
    padding: var(--s-2) var(--s-3);
    background: var(--wash);
    border-radius: var(--r-1);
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
    font-size: var(--t-meta);
    line-height: 20px;
    padding: 0 6px;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-1);
    background: var(--surface);
  }
  .guides,
  .claims,
  .three ul {
    margin: 0;
    padding-left: 1.1em;
    display: grid;
    gap: var(--s-1);
    max-width: var(--measure);
  }
  .folds {
    display: grid;
    border-bottom: 1px solid var(--line);
  }
  .after {
    margin-top: var(--s-3);
  }
  .three {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--s-5);
    margin-top: var(--s-4);
  }
  .quotes {
    display: grid;
    gap: var(--s-3);
  }
  .sources {
    list-style: none;
    padding: 0;
    margin: 0;
    columns: 3 200px;
    column-gap: var(--s-5);
  }
  .sources li {
    break-inside: avoid;
    padding: 1px 0;
  }
  @media (max-width: 899px) {
    .three {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
