# Would I approve these 43 edits?

13 December 2026 · Content Refresh · [Review decisions](labels.tsv) · [Source excerpts](excerpts.json) · [Frozen replay](baseline.json)

**Keep individual sign-off for product claims.** Four of the 16 edits eligible for batch approval in this replay contained an unsupported implication. Three broadened a promise about human review. One put a CMS publishing feature next to the price of a plan that does not list it.

The 43 historical proposals cover five articles in two rounds. No approval, publication, new crawl or live model test took place. “Pass” below means the per-edit eligibility check passed using frozen inputs. A reviewer could still disagree, and separate delivery checks still apply.

## What changed when the claims were checked again?

| Masked editorial decision | Edits | Pass with saved checks | Pass after replay |
| --- | ---: | ---: | ---: |
| Keep as written | 13 | 10 | 9 |
| Revise the wording or placement | 19 | 8 | 5 |
| Hold for evidence or an owner decision | 9 | 2 | 1 |
| Uncertain | 2 | 1 | 1 |
| Total | 43 | 21 | 16 |

Support and usefulness were scored separately. I rated 14 changes useful, 23 mixed and 6 weak. A useful correction can still require owner approval. I found 17 edits with a specific unsupported addition or implication. **Seven passed the saved checks and four passed the replay.** The uncertainty cases are shown separately in both columns and excluded from disagreement counts.

Five decisions changed, all from pass to blocked. E01 and E33 caught a review promise extending to technical operations. E02 caught an unsupported generalization about most AI drafts. E21 flagged a paraphrase that retained the original meaning. E42 stopped for a short quote, while the important question was whether an existing offer should be deleted.

## Four unsupported passes to inspect first

| ID | Article and saved location | Problem | Recommended edit |
| --- | --- | --- | --- |
| E03 | DIY SEO · round 1, edit 6 | “A human review runs before anything goes live” follows a table covering technical fixes, content and backlinks. | Say that generated pages go through human review before publishing. Keep the CMS examples with that sentence. |
| E05 | Structured data · round 1, edit 2 | The schema FAQ implies a person reviews automatically inserted markup. The judge noticed the tension but still accepted it. | Keep the validation instructions. Remove the sign-off clause unless the schema owner confirms it. |
| E14 | AI content · round 1, edit 3 | The sentence applies a content approval statement to SEO fixes, outreach and content together. | Name the exact stage where a person reviews a draft. Distinguish optional approval for other agents. |
| E35 | Profound alternatives · round 2, edit 1 | The checker accepted four statements separately. Their combination implies that the $149 plan sends approved pages to a CMS. | Separate Analytics & Visibility from Marketing Agent Platform. Confirm the status of the removed free offer before replacing it. |

The relevant saved evidence is the [content workflow](excerpts.json) at S10 lines 3–13, optional sign-off at S09 line 39 and the [plan comparison](excerpts.json) at S14 lines 139–158 and 177. An unsupported implication does not establish that the company never offers that service.

**A fifth miss was blocked for a different reason.** E24 kept the broad review promise marked verified. The judge requested a revision because the plans were mixed. Across the 17 unsupported changes, six had a relevant warning in the original claims, three more were downgraded during replay, and three gained a missing claim record. The remaining five are E03, E05, E14, E24 and E35. See the [claim-by-claim mapping](coverage.tsv).

## Where reviewers do unnecessary work

There were 84 saved claim records, with 13 marked for review and 4 ungrounded. Replay added four records and moved eight verified claims to review. That leaves 25 for review and 4 ungrounded across 88 records. All 29 unresolved records have an [editorial note](warnings.tsv).

| New warnings | Count | Finding |
| --- | ---: | --- |
| Match a previously identified risk | 6 | E01, E02, E08, E15, E30, E33. This includes both statistics that lost their 2024 date. |
| Saved excerpt stops too early | 4 | E10, E18, E40, E42. The trial sentence omits “No sales call needed.” The same paragraph in the saved FAQ contains it (S14 line 193). |
| Avoidable warning | 1 | E21. “Most SEO” became “Most of the work” without a new prevalence assertion. |
| Ambiguous scope | 1 | E19. The sentence mentions approved pages in a schema-fix answer. Human interpretation is warranted. |

The four short-quote warnings identify a real limitation of the attached evidence. The fuller FAQ resolves that condition but does not establish that the separate year-long promotion ended. Removing every no-call warning would lose this distinction.

Four edits rated keep were blocked. E21 is the clearest unnecessary interruption. E22 raises an arguable implication about replacing manual monitoring. E23 and E43 link to relevant saved pages, but the judge wanted a decision on overlapping topics. Those are editorial disagreements, not four proven false alarms.

Of the remaining passes, E31 and E41 are wording concerns. Workflow approval alone does not guarantee reviewer expertise, and a monitoring feature cannot guarantee when a reader acts. E39 is unresolved because the badge alone cannot settle formal credential wording. The other uncertain case, E19, was blocked.

## What to test before changing the rules

Ten [synthetic checks](../../apps/api/src/evals/editorial-controls.ts) use five pairs outside the Maintouch articles. Seven behaved as expected. Three exposed gaps. A broader human-review promise passed, a studio package inherited a different package’s export capability, and an unchanged majority claim was flagged after paraphrasing. The complete versus incomplete fee quotations and dated versus undated train statistics behaved as expected.

Next, check what **action** a review promise covers and which **plan** owns each capability. Preserve the source paragraph or table header where the excerpt is incomplete. Compare the subject and quantifier before flagging a new generalization. Test proposed fixes on new examples before measuring them against this set. No application rule was changed during the audit.

## Reproduce locally

From the repository root with dependencies installed, run `pnpm audit:edits`. Open `.data/reviews/2026-12-13/editorial-audit/index.html`. The default filter shows the four unsupported passes. Choose **All edits** to inspect every original and proposal. The command also writes `summary.json`. It requires no database, provider, credentials or external website.

To create a reading deck without the answers, use `pnpm --filter @maintouch/api exec tsx src/scripts/editorial-audit.ts --masked` and redirect stdout to a file. To run the regression checks, use `pnpm --filter @maintouch/api exec vitest run src/evals/editorial-audit.test.ts src/evals/claim-replay.test.ts`. The tests check integrity, coverage and regressions. They report the three known diagnostic gaps independently of the test pass count.

### Method and limits

- I assessed the edits as a single assistant reviewer. I had seen earlier aggregate findings and some examples. I hid the round, labels, judge, rationale and verdicts from the reading deck and locked the [rubric](rubric.md), inputs and [ratings](labels.tsv) before comparing results. This reduces anchoring but is not independent human validation.
- [The input manifest](manifest.json) records the two original rounds, the rubric and 15 saved sources. All ten base hashes matched. During review I added a [separate inventory](links.json) for six previously unlisted internal link targets. All six returned 200 in the saved crawl. This says nothing about their current status. The [lock](lock.json) preserves the hashes of both lists, excerpts and labels. Short excerpts retain the original Markdown line numbers. Full crawl contents stay local.
- [The frozen comparison](baseline.json), [warning notes](warnings.tsv) and [coverage analysis](coverage.tsv) were created after unmasking. The report compares stored versus rechecked claims using the same historical judge and invariant results. Later changes to the running checker appear as local replay differences without rewriting the frozen baseline.
- This evaluates the archived proposals and check behavior at commit `b8305ed`. The replay does not recheck current locks, newer crawls or current owner decisions. The ten diagnostic examples were constructed after reviewing failures. Neither set estimates current model quality, production accuracy, ranking lift or willingness to pay.
