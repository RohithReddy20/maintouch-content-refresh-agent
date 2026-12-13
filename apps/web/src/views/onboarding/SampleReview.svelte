<script lang="ts">
  import { tick } from "svelte";
  import Button from "$lib/ui/Button.svelte";

  let { onfinish }: { onfinish?: () => void } = $props();

  // Original excerpts from the 4 December crawl. The suggested edits are illustrative.
  const faq = "Analytics & Visibility comes with a 5-day free trial.";
  const cases = [
    {
      title: "Free tracking offer",
      page: "What Is AIO in SEO?",
      path: "/blogs/ai-overview-aio-seo-impact",
      before: "Maintouch tracks 35 prompts across all five engines for a full year at no cost.",
      after: "Maintouch’s free tracking offer now ends after five days.",
      question: "Does the FAQ establish that the year-long offer ended?",
      expected: "hold",
      verdict: "Hold the edit",
      why: "The FAQ covers Analytics & Visibility. It doesn’t say whether the separate 35-prompt offer ended. Ask the pricing owner which offer applies before changing the article.",
    },
    {
      title: "Plan trial length",
      page: "Maintouch Pricing",
      path: "/pricing",
      before: faq,
      after: "You can try Analytics & Visibility free for five days.",
      question: "Does the new wording preserve the plan and trial length?",
      expected: "keep",
      verdict: "Keep the edit",
      why: "Both versions name Analytics & Visibility and give the same free trial length. The edit makes no promise about another plan or promotion.",
    },
  ] as const;
  type Choice = "hold" | "keep";
  const labels = { hold: "Hold for review", keep: "Keep edit" };
  let index = $state(0);
  let choices = $state<Choice[]>([]);
  let summary = $state(false);
  let top = $state<HTMLElement>();
  let feedback = $state<HTMLElement>();
  const item = $derived(cases[index]!);
  const choice = $derived(choices[index]);

  async function choose(value: Choice) {
    choices[index] = value;
    await tick();
    feedback?.focus({ preventScroll: true });
    feedback?.scrollIntoView({ block: "nearest" });
  }
  async function move(to: number) {
    summary = to >= cases.length;
    if (!summary) index = to;
    await tick();
    top?.focus({ preventScroll: true });
    top?.scrollIntoView({ block: "nearest" });
  }
  function reset() {
    choices = [];
    void move(0);
  }
</script>

<section class="practice" data-testid="practice-review" aria-label="Practice review">
  <div class="progress">
    <span class="sandbox"><span aria-hidden="true"></span>Practice only</span>
    <span>No model calls or publishing</span>
  </div>
  <div class="headline" tabindex="-1" bind:this={top}>
    <h2 class="title">{summary ? "Your decisions" : item.title}</h2>
    <span class="count">{summary ? "2 reviewed" : `Edit ${index + 1} of ${cases.length}`}</span>
  </div>
  {#if summary}
    {#each cases as row, i (row.title)}
      <section class="recap">
        <h3>{row.title}</h3>
        <p>You chose <strong>{labels[choices[i]!]}</strong></p>
        <p class="muted">{row.why}</p>
        <button class="link" onclick={() => move(i)}>Revisit edit {i + 1}</button>
      </section>
    {/each}
    <div class="actions">
      <Button onclick={reset}>Start over</Button>
      {#if onfinish}<Button variant="primary" onclick={onfinish}>Back to setup</Button>{/if}
    </div>
  {:else}
    <div class="comparison">
      <div class="copy">
        <div class="passage">
          <h3>Original <span>· {item.page}</span></h3>
          <p>{item.before}</p>
        </div>
        <div class="passage proposed">
          <h3>Suggested edit</h3>
          <p>{item.after}</p>
        </div>
      </div>
      <section class="source">
        <h3>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 1.5h6L13 5v9.5H3zM9 2v3.5h3.5M5 8h6m-6 3h4" stroke="currentColor" stroke-linejoin="round" /></svg>
          Pricing FAQ
        </h3>
        <blockquote>“{faq} Sign up and start tracking right away. No sales call needed.”</blockquote>
        <p class="meta">maintouch.com/pricing</p>
      </section>
    </div>
    <details>
      <summary>Saved sources · 4 Dec 2026</summary>
      <p>Original · maintouch.com{item.path}</p>
      <p>Evidence · maintouch.com/pricing</p>
      <p>These excerpts come from a saved crawl. The suggestions are examples. Live offers may have changed.</p>
    </details>

    {#if !choice}
      <p class="question">{item.question}</p>
      <div class="actions">
        <Button data-testid="practice-hold" onclick={() => choose("hold")}>{labels.hold}</Button>
        <Button data-testid="practice-keep" onclick={() => choose("keep")}>{labels.keep}</Button>
      </div>
    {:else}
      <div class="feedback" tabindex="-1" bind:this={feedback} data-testid="practice-reason">
        <p class="meta">You chose {labels[choice]}</p>
        <h3>{item.verdict}{choice !== item.expected ? " instead" : ""}</h3>
        <p>{item.why}</p>
        <div class="actions">
          <button class="link" onclick={() => { choices.splice(index, 1, choice === "hold" ? "keep" : "hold"); }}>
            {choice === "hold" ? "Keep instead" : "Hold instead"}
          </button>
          <Button variant="primary" onclick={() => move(index + 1)}>{index === cases.length - 1 ? "Review decisions" : "Next edit →"}</Button>
        </div>
      </div>
    {/if}
  {/if}
</section>

<style>
  .practice { display: grid; min-width: 0; gap: var(--s-4); font-size: var(--t-ui); line-height: 1.5; overflow-wrap: anywhere; }
  .progress, .headline, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
  .progress, .count, .meta, summary, details p { font-size: 0.8125rem; color: var(--text-2); }
  .sandbox { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; color: var(--ink); }
  .sandbox span { background: var(--signal); width: 8px; height: 8px; border-radius: var(--r-px); }
  .headline { justify-content: space-between; scroll-margin: 1rem; }
  .count { font-variant-numeric: tabular-nums; }
  .comparison { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); border: 1px solid var(--line-strong); border-radius: var(--r-2); overflow: hidden; }
  .copy { display: grid; }
  .passage, .source { padding: var(--s-4); display: grid; align-content: start; gap: var(--s-2); }
  .passage p, blockquote { font-size: 1rem; line-height: 1.5; margin: 0; }
  .passage h3 span { font-weight: 400; color: var(--text-2); }
  .proposed { background: var(--signal-tint); box-shadow: inset 3px 0 var(--signal); }
  .source { border-left: 1px solid var(--line); background: var(--canvas); }
  .source h3 { display: flex; gap: var(--s-1); align-items: center; }
  .source .meta { margin-top: var(--s-2); }
  details { margin-block: -0.65rem; }
  summary { min-height: 40px; padding-block: 10px; cursor: pointer; }
  details p { margin-bottom: var(--s-1); }
  .question { font-size: var(--t-read); font-weight: 550; }
  .actions :global(.btn) { min-height: 44px; }
  .feedback { display: grid; gap: var(--s-2); scroll-margin: 12px; }
  .feedback h3 { font-size: 1.125rem; }
  .feedback .actions { margin-top: var(--s-1); }
  .recap { padding-block-start: var(--s-3); border-top: 1px solid var(--line); display: grid; gap: var(--s-2); }
  .link { min-height: 44px; width: fit-content; text-decoration: underline; text-underline-offset: 3px; padding: 0 6px; background: none; border: 0; }
  @media (max-width: 639px) {
    .comparison { grid-template-columns: minmax(0, 1fr); }
    .source { border-left: none; border-top: 1px solid var(--line); }
    .source .meta { margin: 0; }
    .progress { gap: 2px 10px; }
    .passage, .source { padding: 12px; gap: var(--s-1); }
    .passage p, blockquote { font-size: 0.9375rem; line-height: 1.4; }
    .practice { gap: var(--s-3); }
    .actions { justify-content: space-between; }
    .actions :global(.btn) { flex: 1; }
  }
</style>
