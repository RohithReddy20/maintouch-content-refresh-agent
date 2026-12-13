# What the evidence check catches

13 December 2026 · [Product changes](generalization.md) · [Saved examples](../evals/rounds)

A quote can be genuine and still support a narrower claim. For example, a source can confirm a five-day trial while saying nothing about a sales call. The inbox now shows the quote and the specific issue together. The original verifier explanation remains available under the warning.

An unresolved claim excludes that edit from bulk approval. An editor can inspect the source, change the draft or sign off individually. The page score is separate. Saved human edits continue to require explicit sign-off.

## Replay of two saved rounds

These are the same five pages drafted twice. The local check compared each proposed edit with its original text and the saved verifier output. It used the saved quotations and verification flags. No new crawl, drafts, judge decisions or model calls were part of this comparison. The original benchmark files are unchanged.

| Saved round | Edits | Previously verified claims moved to review | Additional claims detected | Claims needing review before → after |
| --- | ---: | ---: | ---: | ---: |
| [First](../evals/rounds/round-1/golden-set.json) | 24 | 4 | 1 | 8 → 13 |
| [Second](../evals/rounds/round-2/golden-set.json) | 19 | 4 | 3 | 5 → 12 |
| **Total** | **43** | **8** | **4** | **13 → 25** |

The 12 new flags are requests for editorial decisions. They do not establish accuracy or the number of false statements.

| Count | Finding | Decision for the editor |
| ---: | --- | --- |
| 4 | Human review appears alongside technical fixes. The quote describes generated pages. | Check which changes a person reviews. |
| 4 | Free trial copy also promises no sales call. | Find a quote that confirms the sales process or remove that promise. |
| 2 | The draft keeps 46% or 17% but drops 2024. | Restore the study year or supply a newer source. |
| 1 | The draft asserts what most AI drafts lack. | Support the prevalence claim or present the point as advice. |
| 1 | “Most SEO is writing…” becomes “Most of the work is writing…”. | Possible false alarm. The broader wording may simply restate the original. |

## How it works

- New drafts and waiting reviews use the [same evidence check](../packages/shared/src/claims.ts). It checks quote contents, numeric units, citations and [English wording](../packages/shared/src/claim-scope.ts). It can lower confidence or request review. It cannot upgrade an unresolved decision.
- At review time, if a newer stored copy of a source exists, the quote must still appear in it. Missing or outdated crawl data limits what the app can confirm. Opening the inbox does not fetch live pages. Review warnings are calculated on read and leave historical verification records intact.
- If a proposed edit repeats the original text exactly, the drafter drops it. If all edits are repeats, the run stops before verification and judging. This saves two model stages on that path. The draft itself still consumes usage.
- The wording checks are heuristics. They can miss paraphrases, unusual plan names and qualifiers in other languages. A matching quote alone cannot establish that a source is correct. The revised prompts still need evaluation on unseen sites with human labels.

## Reproduce the checks

Run the following from the repository root. These two suites use saved data and local examples.

```sh
pnpm -C apps/api exec vitest run src/evals/claim-replay.test.ts
pnpm -C packages/shared exec vitest run src/claims.test.ts src/text.test.ts
```

The [API review test](../apps/api/src/routes/runs.test.ts) also exercises a missed claim through the queue, detail, reload and bulk approval. It needs the project's test database. The [phone test](../apps/web/e2e/onboarding.spec.ts) runs with browser fixtures via `pnpm e2e:generalized`.
