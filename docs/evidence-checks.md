# What the evidence check catches

14 December 2026 · [Product changes](generalization.md) · [Saved examples](../evals/rounds)

A quote can be genuine and still support a narrower claim. For example, a source can confirm a five-day trial while saying nothing about a sales call. The inbox now shows the quote and the specific issue together. The original verifier explanation remains available under the warning.

An unresolved claim excludes that edit from bulk approval. Open the saved context to inspect a unique matching paragraph or the row and headings of a table. Missing or ambiguous quotes do not get invented context. The claim itself still needs evidence.

For an exception, **Review & sign off** asks for a reason. The approval is tied to the wording, edit and supporting evidence. A warning remains visible even after an exception. The reason stays in local review history. The one-edit export includes the decision and its status, without the private reason or surrounding passage. The page score is separate. Saved human edits require explicit sign-off.

## What changed on the 43 saved proposals

The [frozen editorial audit](../evals/editorial-audit/README.md) records the earlier result. The same labels, proposals, quoted sources and judge verdicts are used at all three stages. The counts below describe edits, each of which may contain several claims.

| Per-edit result | Saved decisions | Frozen replay | Updated replay |
| --- | ---: | ---: | ---: |
| Eligible for bulk approval, out of 43 | 21 | 16 | 12 |
| Eligible despite an unsupported addition, out of 17 flagged by the reviewer | 7 | 4 | 0 |
| Blocked despite a recommendation to keep | 3 | 4 | 4 |

The updated check sends E03, E05, E14 and E35 for individual review. Three concern who reviews which work. One associates a feature with a price without evidence that the feature belongs to that plan. E18, E24 and E34 gain warnings without changing eligibility. E21, E22, E23 and E43 remain blocked despite a keep recommendation. One uncertain case (E39) and two proposals the reviewer would revise (E31 and E41) still qualify.

This is a retrospective check on five articles. A single assistant reviewed masked proposals after prior exposure to some examples. The rules were developed with access to the examples. These results cannot establish an accuracy rate for another website or measure the new verifier prompt.

The [separate diagnostic cases](../apps/api/src/evals/scope-challenge.ts) pair 20 statements with 20 small changes to their scope. The [recorded observations](../evals/claim-diagnostics/observations.json) show 24 of 40 matches at the starting revision and 33 after the first change. Further development used these examples and now yields 40 of 40. Four formatting variants give 160 correlated checks. They are regression tests from the same 40 cases.

## Earlier claim-level results at the frozen replay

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
- At review time the quote must still appear in the current saved source. A later failed scan keeps the last good copy for reference but suspends it as current evidence. A failed target scan pauses review and delivery. A later successful scan can clear that failure. Opening the inbox does not fetch live pages. Historical verification records remain intact.
- Plan and feature evidence must support their association. Separate mentions, a dropped year, a broader claim about who performs an action or a change from “some” to “most” may require review.
- If a proposed edit repeats the original text exactly, the drafter drops it. If all edits are repeats, the run stops before verification and judging. This saves two model stages on that path. The draft itself still consumes usage.
- The wording checks are heuristics. They can miss paraphrases, unusual plan names and qualifiers in other languages. A matching quote alone cannot establish that a source is correct. The revised prompts still need evaluation on unseen sites with human labels.

## Reproduce the checks

Run these checks from the repository root. The audit writes the three-stage report to `.data/reviews/2026-12-13/editorial-audit/index.html`. In `summary.json`, `comparison.current` holds the latest per-edit results. The original top-level counts preserve the frozen comparison.

```sh
pnpm audit:edits
pnpm -C apps/api exec vitest run src/evals/claim-replay.test.ts src/evals/editorial-audit.test.ts
pnpm -C packages/shared exec vitest run src/claims.test.ts src/text.test.ts src/scope-pairs.test.ts src/evidence-context.test.ts
```

The [API review test](../apps/api/src/routes/runs.test.ts) also exercises a missed claim through the queue, detail, reload and bulk approval. It needs the project's test database. The [phone test](../apps/web/e2e/onboarding.spec.ts) runs with browser fixtures via `pnpm e2e:generalized`.
