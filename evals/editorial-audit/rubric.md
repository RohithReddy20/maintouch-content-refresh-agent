# Editorial decisions for the December drafts

Freeze the two saved rounds, the source inventory and this rubric before reviewing the 43 edits. Use one edit as the unit. Keep repeat suggestions on a page separate, and also report pages. These are five pages sampled twice, so the 43 decisions are correlated.

## Review procedure

Order edits by the SHA-256 digest of `mt-editorial-v1/` followed by their stored edit ID. Show only a sequential code, the page and section, the original and proposed wording, cited URLs and saved quotations. Hide round, ID, model, explanation, verifier and judge decisions, checks and cost. Inspect the same December 4 saved source pages as needed. Look for support beyond the supplied quotes and identify where that changes the interpretation. Do not fetch current pages.

Judge the **change**. A retained, unrelated issue in the original is outside the edit unless the new wording strengthens, reframes or relies on it. A statement on the site establishes what the site says. It does not independently validate outcomes or comparisons. Record both the scope of the source and the reader benefit.

| Dimension | Choices |
| --- | --- |
| Evidence | `supported` for bounded claims and faithful paraphrases, `unsupported` for a specific added assertion lacking sufficient support or contradicting the source, `neutral` for a structural or advisory change with no new material assertion, `uncertain` for genuinely ambiguous evidence |
| Usefulness | `useful` for a concrete gain in meaning, navigation or clarity, `mixed` for a gain with avoidable cost, `weak` for redundancy, promotion or distraction |
| Decision | `keep` for useful edits safe as written, `revise` for an identifiable repair to the wording or placement, `hold` for a material claim needing new evidence or a decision from the owner, `uncertain` when the evidence cannot resolve the call |

For unsupported changes, identify the risky passage with an exact fragment of the proposed text and describe the problem. Include a repair or a specific question. Use `uncertain` separately and exclude it from disagreement counts. Lock every decision with a hash before unmasking. These are one assistant's editorial judgments with prior exposure to the project and some aggregate findings. They are neither independent human labels nor a new model benchmark.

## Comparison after lock

Reconstruct per-edit eligibility twice with the same stored invariant failures and judge verdict. Use saved claim statuses first, then apply today's claim recheck to the frozen claims with the original URL. Count missing judge verdicts as blocked. Do not infer individual approvals, actual publication or live guardrails. Check the same cases on both passes. Preserve the original evidence files.

- A risky pass is an eligible edit marked unsupported. Show quality-only disagreements separately.
- A conservative block is an ineligible keep. Attribute each to its actual checks. Review claim warnings individually before calling them unnecessary.
- For each tagged addition, inspect whether a recorded claim covers the disputed assertion, whether the check flagged that issue and whether a different check prevented approval. An unrelated warning is not a successful detection.
- Keep saved-quote sufficiency separate from corroboration elsewhere on the same site. Do not tune on this set or infer a production error rate.
