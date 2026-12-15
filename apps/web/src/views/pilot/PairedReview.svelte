<script lang="ts">
  import { tick, untrack } from "svelte";
  import type { DraftInputs } from "@maintouch/shared";
  import Button from "$lib/ui/Button.svelte";
  import DraftAssessment from "../inbox/DraftAssessment.svelte";
  import DraftEvidence from "../inbox/DraftEvidence.svelte";
  import QuoteComparison from "../inbox/QuoteComparison.svelte";
  import { locateClaims, sentenceSpans } from "../inbox/proof";

  type Article = {
    name: string; title: string; sections: [string, string][];
    sourceTitle: string; source: string[];
    edit: { originalText: string; proposedText: string } | null;
    explanation: string | null;
    matches: { quote: string; claim: string }[];
  };
  type Decision = { decision: string; note: string };
  let { articles, choices, format, noteLimit }: {
    articles: Article[]; choices: string[]; format: { packet: string; schemaVersion: number }; noteLimit: number;
  } = $props();

  function blank() {
    return articles.map(() => ({ decision: "", note: "" }));
  }
  let index = $state(0);
  let heading = $state<HTMLHeadingElement>();
  let locked = $state.raw<readonly Readonly<Decision>[] | null>(null);
  let answers = $state(blank());
  const opened = $state<number[][]>(untrack(() => articles.map(() => [])));
  const article = $derived(articles[index]!);
  const completed = $derived(answers.filter(row => row.decision).length);
  const ready = $derived(completed === articles.length);

  // Reconstruct the supplied counts from the standalone pilot seed. Its runs predate recorded inputs.
  const inputs = $derived<DraftInputs>({
    facts: article.source.length, searchSource: null, comparison: "none", strikingQueries: 0, prompts: 0, answerSamples: 0,
  });
  const sentences = $derived.by(() => {
    if (!locked || !article.edit) return [];
    const draft = article.edit.proposedText;
    const spans = sentenceSpans(draft);
    const located = locateClaims(article.matches.map(({ quote, claim }) => ({ id: quote, claim })), draft, spans);
    return article.source.map(quote => {
      const n = located.get(quote);
      const span = n == null ? null : spans[n];
      return span ? draft.slice(span.start, span.contentEnd) : null;
    });
  });

  async function move(to: number) {
    index = to;
    await tick();
    heading?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function lock() {
    if (locked || !ready) return;
    locked = Object.freeze(answers.map(row => Object.freeze({ ...row })));
    answers = blank();
    void move(0);
  }

  function download() {
    if (!ready) return;
    const first = locked;
    const rows = articles.map(({ title }, i) => first
      ? { title, first: first[i], second: answers[i], comparisonsOpened: opened[i]!.length }
      : { title, ...answers[i] });
    const data = first ? { ...format, articles: rows } : rows;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    link.download = first ? "editorial-comparison.json" : "editorial-decisions.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }
</script>

<div class="sheet">
  <header>
    <h1>Editorial review</h1>
    <output aria-live="polite">Pass {locked ? 2 : 1} of 2 · {completed} of {articles.length} reviewed</output>
  </header>
  {#key (locked ? "second" : "first") + index}
    <article>
      <p class="folio">Article {index + 1} / {articles.length} · {article.name}</p>
      <h2 tabindex="-1" bind:this={heading}>{article.title}</h2>
      <div class="columns">
        <section>
          {#if article.edit}
            <h3>Original passage</h3>
            <p>{article.edit.originalText}</p>
            <h3>Proposed replacement</h3>
            <p class="proposed">{article.edit.proposedText}</p>
          {:else}
            <h3>Keep the article unchanged</h3>
            {#if locked}
              <p class="meta">Inputs reconstructed from the original pilot setup.</p>
              <DraftAssessment {inputs} reason={article.explanation} />
            {:else}
              <p>{article.explanation}</p>
            {/if}
          {/if}
          <details>
            <summary>Read the original article</summary>
            {#each article.sections as [title, body], i (title)}
              <h4>{title}{i === article.sections.length - 1 ? " · Locked" : ""}</h4>
              <p>{body}</p>
            {/each}
          </details>
        </section>
        <aside>
          <h3>{article.sourceTitle}</h3>
          {#each article.source as quote, i (quote)}
            {#if locked && sentences[i]}
              <div class="match">
                <QuoteComparison {quote} sentence={sentences[i]!} oncompare={() => {
                  if (!opened[index]!.includes(i)) opened[index]!.push(i);
                }} />
              </div>
            {:else}
              <p>{quote}</p>
            {/if}
          {/each}
          {#if !locked}
            <p class="meta">Three facts supplied. No search or AI answer samples.</p>
          {:else if article.edit}
            <p class="meta">Inputs reconstructed from the original pilot setup.</p>
            <DraftEvidence {inputs} />
          {/if}
        </aside>
        <div class="response">
          <fieldset>
            <legend>Would you accept this recommendation?</legend>
            {#each choices as choice (choice)}
              <label><input type="radio" name="decision" value={choice} bind:group={answers[index]!.decision} /> {choice}</label>
            {/each}
          </fieldset>
          <label class="notes">What informed your decision? <span class="muted">Optional</span>
            <textarea rows="2" maxlength={noteLimit} bind:value={answers[index]!.note}></textarea>
          </label>
        </div>
      </div>
    </article>
  {/key}
  <nav aria-label="Article review">
    <Button disabled={!index} onclick={() => move(index - 1)}>Previous</Button>
    {#if index < articles.length - 1}
      <Button variant="primary" disabled={!answers[index]!.decision} onclick={() => move(index + 1)}>Next article →</Button>
    {:else if locked}
      <Button variant="primary" disabled={!ready} onclick={download}>Download both passes</Button>
    {:else}
      <Button disabled={!ready} onclick={download}>Download first pass</Button>
      <Button variant="primary" disabled={!ready} onclick={lock}>Lock and start pass 2 →</Button>
    {/if}
  </nav>
  <footer>
    {#if locked}
      <p>First pass locked. The download includes both sets of decisions and notes, plus the number of distinct comparisons opened per article.</p>
    {:else}
      <p>Lock your first pass to see the review tools. You can’t change your first answers after locking them.</p>
    {/if}
    <p>Two fictional websites. Everything stays in this tab until you download. Reloading clears the review.</p>
  </footer>
</div>

<style>
  .sheet {
    max-width: 1080px; margin: 0 auto; padding: clamp(14px, 4vw, 44px);
    overflow-wrap: anywhere; font-size: var(--t-read); line-height: var(--lh-read);
  }
  header, nav, fieldset, fieldset label { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
  header, nav { justify-content: space-between; }
  header { border-bottom: 1px solid var(--ink); padding-bottom: var(--s-3); }
  h1 { font-size: var(--t-ui); }
  h1::before { content: ""; display: inline-block; width: 10px; height: 10px; margin-right: var(--s-2); background: var(--signal); }
  output, .notes, footer, aside, details { font-size: var(--t-ui); line-height: 1.55; }
  output, .meta, footer { color: var(--text-2); }
  .folio, h3 { font-size: var(--t-meta); text-transform: uppercase; letter-spacing: .08em; font-weight: 600; }
  .folio { margin: var(--s-5) 0 var(--s-1); color: var(--text-2); }
  h2 { font: 400 clamp(1.8rem, 4.2vw, 3rem)/1.1 var(--font-display); letter-spacing: -.03em; margin-bottom: var(--s-5); }
  h2:focus { outline: none; }
  .columns {
    display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    grid-template-rows: max-content 1fr; column-gap: clamp(16px, 3vw, 36px); align-items: start;
  }
  section .meta { margin-bottom: var(--s-2); }
  .response { min-width: 0; }
  section { padding-top: var(--s-3); }
  section h3, h4 { margin: var(--s-4) 0 var(--s-2); }
  section h3:first-child { margin-top: 0; }
  .proposed { border-left: 2px solid var(--signal); padding-left: var(--s-3); }
  summary { display: list-item; line-height: 44px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  aside { background: var(--surface); border-top: 2px solid var(--ink); padding: var(--s-4); display: grid; gap: var(--s-3); }
  .match { min-width: 0; display: flex; flex-direction: column; gap: var(--s-1); }
  fieldset { min-width: 0; margin: var(--s-5) 0 var(--s-3); padding: 0; border: 0; }
  legend { font-weight: 600; margin-bottom: var(--s-2); padding: 0; }
  fieldset label {
    justify-content: center; cursor: pointer; border: 1px solid var(--line-input); background: var(--surface);
    border-radius: var(--r-1); min-height: 44px; padding: 0 var(--s-4); font-size: var(--t-ui);
  }
  fieldset label:has(:checked) { border-color: var(--ink); color: var(--surface); background: var(--ink); }
  fieldset label:has(:focus-visible) { outline: var(--focus-ring); outline-offset: var(--focus-offset); }
  input { margin: 0; accent-color: var(--ink); width: 17px; height: 17px; }
  textarea { display: block; width: 100%; resize: vertical; font-size: var(--t-read); margin-top: var(--s-1); }
  nav { margin: var(--s-4) 0; }
  nav :global(button:first-child) { margin-right: auto; }
  footer { border-top: 1px solid var(--line-strong); padding-top: var(--s-3); }
  @media (min-width: 741px) {
    aside { grid-area: 1 / 2 / 3 / 3; }
    fieldset { display: grid; grid-template-columns: repeat(4, 1fr); }
    fieldset label { padding: 0 var(--s-1); }
  }
  @media (max-width: 740px) {
    .columns { grid-template-columns: minmax(0, 1fr); gap: var(--s-2); }
    .folio, fieldset { margin-top: var(--s-3); }
    section { padding: 0; }
    aside { padding: var(--s-3); }
    fieldset { display: grid; grid-template-columns: 1fr 1fr; }
    fieldset label { padding: 0; }
    nav :global(button) { flex-grow: 1; min-height: 44px; }
  }
</style>
