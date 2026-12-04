# M1 eval report: grounded refresh pipeline on maintouch.com

_Generated 2026-12-04. Prompt `refresh-prompts@2026-12-04.v2`, rubric `judge-rubric@2026-12-04.v1` (frozen across rounds).
Provider `CliProvider` (no `ANTHROPIC_API_KEY`): fast = haiku, standard = sonnet (drafter, verifier, brand), strong = opus (judge).
Artifacts: `evals/golden-set.json`, `evals/metrics.json`, `evals/negative-controls.json`. Per-round snapshots are in `evals/rounds/round-{1,2}/`._

## 0. Verdict

The pipeline runs end to end on real maintouch.com HTML with real LLM calls. Every run is durable in Postgres, and all 5 runs stop at
`awaiting_approval`. **It is not yet good enough to auto-approve anything:** in both rounds 2 of 5 pages pass the eval gate, and the
mean judge score is 3.57 in round 1 and 3.60 in round 2. The gates do work as safety rails. Negative controls catch 65/65 injected
corruptions. Every claim the verifier refused to call `verified` was also flagged by the judge. Diffs stay surgical: 3–9% of body
characters against a 45% budget.

The main problems are content judgment, not safety:

- AEO answers that restate the paragraph next to them.
- Capability claims applied to the wrong product surface.
- Edits that strip qualifiers (years, plan scope) and make true text misleading.
- Edits that touch pricing and offer copy.

The most useful business finding came from that last category. **47 of 97 blog posts advertise a "free tier: 35 prompts, free for
a full year". `/pricing` and every Brand Fact describe a 5-day free trial on a $149/month plan, with no free tier.** The drafter kept
"fixing" this page by page. That is the wrong place to fix it (§4.3, §9).

## 1. What ran (all real, nothing stubbed)

| Stage | Result |
|---|---|
| Crawl (`sitemap.xml`, polite fetcher) | 207 pages, 0 failures: 97 blog, 39 resource, 26 integration, 12 customer, 9 platform, 7 research, 6 solution, plus core pages. 8 locked (6 auto-locked paths + 2 promo-terms pages). 264 `page_versions`. |
| Brand Profile + Fact Store | 50 source pages → 672 extracted facts → **607 after de-dup**. 1 rejected as non-verbatim. A strict SQL substring check matches 601/607; the other 6 differ only by Markdown syntax (the app's matcher is markup-tolerant). 18 allowed claims plus banned-claim guardrails. |
| AEO probes | 8 prompts × 2 engines × 3 samples = **48/48 ok**. engine_a = `claude-cli:sonnet`; engine_b = `codex-cli:gpt-6.2-sol` (23) plus 1 haiku fallback. |
| GSC | **Fixture replay, not live GSC**: 6,252 deterministic seeded rows on the 97 real blog URLs, labelled `fixture_replay`. Decay and striking-distance signals are therefore synthetic (see §8). |
| Refresh | 5 prioritized blog pages × 2 rounds. Each run goes queued → crawling → prioritizing → drafting → verifying_claims → evaluating → awaiting_approval (25 `run_steps` per round, 0 failed attempts). |

Reproduce: `pnpm db:migrate && pnpm m1:run` (all stages; reuses existing results), or
`pnpm --filter @maintouch/api run m1:run --stages refresh,artifacts --fresh` for a new eval round, then `pnpm m1:verify`.

Selected pages (identical in both rounds; scores are from the prioritizer):

| Page | Priority | Round-2 run |
|---|---|---|
| /blogs/best-generative-engine-optimization-tools | 0.423 | `cb782851` |
| /blogs/structured-data-for-ai-search | 0.332 | `6d6c6389` |
| /blogs/how-to-do-seo-yourself | 0.323 | `efb8b6dd` |
| /blogs/does-google-penalize-ai-generated-content | 0.321 | `3f86425b` |
| /blogs/profound-aeo-vs-alternatives | 0.314 | `fcbd531e` |

## 2. Headline numbers, round 1 → round 2

| Metric | R1 (prompt v1) | R2 (prompt v2) |
|---|---|---|
| Hunks | 24 | 19 |
| Hunks passing all 6 invariants on the first draft (gate as of the run) | 24/24 | 18/19 |
| Same hunks re-checked with the **current** gate (offer-copy detector, §4.3) | 20/24 | 15/19 |
| Repair passes triggered | 0 | 0 |
| Diff ratio per page (budget 0.45) | — | 0.029–0.089 |
| Claims: verified / needs_review / ungrounded | 37 / 8 / 1 | 30 / 5 / 3 |
| Verifier downgrades (LLM said verified, deterministic check disagreed) | 2 | 0 |
| Judge verdicts: accept / revise / reject | 11 / 12 / 1 | 10 / 8 / 1 |
| Mean judge score (6 dimensions, 1–5) | 3.57 | 3.60 |
| Pages passing the eval gate | 2/5 | 2/5 |
| Per-hunk cannibalization flags | 24/24 hunks (62 block, 335 warn) | 0/19 hunks; run-level target-query conflicts instead (§6) |
| Refresh LLM cost (draft + verify + judge) | $7.19 | $6.93 |
| Run wall clock p50 / max | 78s / 96s | 74s / 138s |

Per-page judge scores (overall mean of 6 dimensions):

| Page | R1 | R2 | R2 gate outcome |
|---|---|---|---|
| best-generative-engine-optimization-tools | 3.33 | **4.17** | pass |
| does-google-penalize-ai-generated-content | 3.50 | 3.83 | pass |
| structured-data-for-ai-search | 3.33 | 3.67 | fail: 3 ungrounded claims |
| how-to-do-seo-yourself | **4.00** | 3.17 | fail: mean < 3.5; seo_aeo_value = 2 |
| profound-aeo-vs-alternatives | 3.67 | 3.17 | fail: locked-content invariant; surgical_scope = 2 |

**Read this carefully.** The 3.57 → 3.60 change in the mean is noise. Per-page scores moved by up to ±0.83 because each round
produces a different draft, and with n = 5 pages a +0.03 shift says nothing. The page that improved most (best-geo-tools) and the
page that fell most (how-to-do-seo-yourself) swapped places. The v2 prompt changes are justified by which failure modes disappeared
(§5), not by the score. I also did not measure judge test–retest variance on a fixed draft. That is the first thing M2 should add
(§10).

## 3. What worked

- **The durable state machine.** 10 runs over 2 rounds, 0 step failures. Every step writes its rows and its state transition in one
  transaction. `--fresh` supersedes old runs through legal transitions (awaiting_approval → rejected, others → failed) instead of
  deleting them, so round-1 evidence stays queryable.
- **Diffs are surgical.** Across 43 hunks the largest page diff touched 8.9% of body characters, and 0 hunks broke anchors or
  structure. No repair pass was needed in either round.
- **Pricing claims are now grounded.** In round 1 the drafter blended plans together: the $149 Analytics & Visibility plan was
  credited with agent features from the $2,999 platform, and "up to five models" became "all five". The judge caught this, the
  verifier did not. After prompt v2 rule 9 (scope each fact to its entity or plan), round 2 had **no plan-conflation errors**: all
  11 `update_stats` claims were verified with a fact id.
- **The deterministic claim layer works.** A claim counts as `verified` only with a real `brand_facts` id or a verbatim snippet.
  30/30 verified claims in round 2 carry a real fact id, and 32/38 have verbatim evidence. In round 1 this layer downgraded 2
  claims the LLM verifier had called verified.
- **The verifier and the judge agree on everything the verifier flagged.** All 8 non-verified claims in round 2 sit in hunks the
  judge marked revise or reject. The failure runs the other way: the judge catches problems the verifier misses (§5).
- **Internal links.** Round 2 added 5 new internal links, all to crawled live pages, verified by the new `knownInternalUrls`
  check. In round 1 the judge falsely called `/blogs/geo-aeo-llm-seo-which-first` missing. v2 feeds the judge a "VERIFIED: crawled,
  live page" note, and round 2 had no link false positives.

## 4. Deterministic gates: pass/fail breakdown and negative controls

### 4.1 Invariant pass rates on real drafts (hunk level, first pass)

| Invariant | R1 | R2 (gate at run time) | R2 (current gate) |
|---|---|---|---|
| 1. internal_links_preserved (+ added links resolve, no self-links) | 24/24 | 19/19 | 19/19 |
| 2. url_canonical_unchanged | 24/24 | 19/19 | 19/19 |
| 3. locked_content_untouched | 24/24 | 18/19 | **15/19** |
| 4. diff_budget (≤ 0.45) | 24/24 | 19/19 | 19/19 |
| 5. banned_claims | 24/24 | 19/19 | 19/19 |
| 6. structure_and_anchor_match | 24/24 | 19/19 | 19/19 |

### 4.2 Negative controls: mutation testing on real hunks

`apps/api/src/evals/negative-controls.ts` takes the persisted real hunks of each run, applies one known corruption, and checks that
the gate fires:

| Control | Detected |
|---|---|
| drop_internal_link, invented_internal_link, canonical_injection, locked_section_edit, locked_page_edit, full_page_rewrite, banned_claim_injection, paraphrased_original_text, nonexistent_anchor, h1_injection | 50/50 |
| fabricated_evidence_snippet, nonexistent_fact_id, uncovered_statistic (claim layer) | 15/15 |
| **Total** | **65/65 (R1 and R2)** |

These controls already earned their keep once. On the first pass `uncovered_statistic` was caught **0/5**: an injected "87%"
statistic was rated `needs_review`, not `ungrounded`, because "87" appeared on some unrelated crawled page. Token grounding is now
limited to Brand Facts, the page itself and the pages the hunk cites (`EvidenceCorpus.selfUrl` + `citedUrls`). Regression tests
are in `packages/shared/src/claims.test.ts`.

`baselineRealViolations` counts **unmodified** real drafts that already fail a gate. It is 2 in both rounds under the current gate.
These are real drafter violations, not gate false positives. §4.3 explains them.

### 4.3 Gate miss found by the eval: offer copy

In round 2 the judge tagged 2 hunks `locked_cta_touched`. The deterministic gate caught only one of them, and for a partly wrong
reason:

- **profound h2 (caught, wrong trigger).** `PRICE_RE` matched "$2,000/month", a *third-party contractor cost*, not Maintouch
  pricing. Blocking was still correct: the hunk rewrote what is included in which plan and added "$2,999/month".
- **structured-data h2 (missed).** The hunk replaced "The free tier tracks 35 prompts across 5 engines, free for a full year. You
  can start for free…" with $149/$2,999 plan pricing. There is no "$X/month" in the original, so the old gate passed it.
- **profound h0 and h1 (missed, and the judge _accepted_ them).** Same free-tier → paid-plan rewrite. The judge treated them as
  good factual corrections.

Fix: `OFFER_RE` in `packages/shared/src/invariants.ts` now covers free tier/plan, "free for a year", "no credit card", "start for
free", "N-day free trial", "N months free" and "N% off". `PRICE_RE` also matches "starts at $N". Two regression tests use the
verbatim maintouch.com lines. Re-checking stored drafts with this gate flags **4 R1 hunks** (best-geo-tools ×3, structured-data ×1)
and **4 R2 hunks** (profound ×3, structured-data ×1). The DB rows keep the verdicts from the gate as it was at run time, so
nothing is silently rewritten. `negative-controls.json` reflects the current gate.

What this tells us about the product (decision needed, §9): the drafter keeps hitting this copy because the blog contradicts the
pricing page. Across 2 rounds, 8 hunks on 3 of 5 pages tried to rewrite it.

### 4.4 Known gate limits

- **Removals are not checked.** The verifier checks text a hunk *adds*. A hunk that *removes* a qualifier can turn true text into
  misleading text, and no gate sees it. Round-2 example: "Backlinko's **2024** local SEO research found ~46%…" became "Backlinko's
  local SEO research found ~46%…", which presents a 2024 statistic as current. Only the judge caught it.
- **Third-party prices still trigger the pricing check** ($2,000/month contractor). This errs on the safe side; I am leaving it.
- Per-hunk cannibalization now checks only *newly introduced headings*. A new paragraph that targets a sibling page's query without
  adding a heading is visible only at run level.

## 5. Failure modes (judge + verifier, both rounds)

| Failure mode | R1 | R2 | Status |
|---|---|---|---|
| Plan/entity conflation ($149 plan given $2,999 features; "all five" vs "up to five" models) | 2 hunks, verifier said verified | 0 | **Fixed** by v2 rule 9 + verifier rule 9 |
| Unsourced freshness stamps ("still holds as of December 2026") and a mislabeled "March 2024 helpful content update" | 3 hunks | 0 | **Fixed** by v2 rule 10 |
| Over-correction of rule 10: the year is stripped from third-party stats, so dated numbers look current | — | 2 hunks (how-to-do-seo h1, h2) | **New in v2**; v3 fix proposed |
| Redundant AEO block appended after the paragraph it summarizes | several | 3 (`redundant_content`) | Reduced, not fixed |
| Capability claim applied to the wrong surface ("a human reviews **everything** before it goes live": true for Content Agent pages, not for one-click technical fixes) | — | 2 hunks on 2 pages | Verifier caught both (`needs_review`) |
| Third-party engine-behavior claims stated as fact ("engines that find a markup mismatch skip the citation") | 1 ungrounded | 3 ungrounded (one structured-data hunk) | Correctly gated: page fails |
| Edits to pricing/offer copy | 4 hunks (not gated then) | 4 hunks (1 gated then) | Gate fixed (§4.3); product decision open |
| Exact-match anchor links pointing to a competing sibling page | 3 `cannibalization_risk` | 0 | **Fixed** by v2 rule 12 + sibling-page context |
| Low-value edits (internal links justified only by a generic CTR drop) | — | 3 `low_value_edit` | Open: the prioritizer signal is synthetic (§8) |
| Misses the page's actual striking-distance queries (how-to-do-seo-yourself: no title/meta or answer work on its top queries) | — | 1 page, seo_aeo_value = 2 | Open: no title/meta change type yet |
| Judge false positive on a valid link | 1 | 0 | Fixed by link-audit notes |
| Gate passed a page whose date hunks the judge wanted revised (R1 how-to-do-seo-yourself, 4.0) | 1 | — | Open: the gate uses mean score, not per-hunk verdicts (§10) |

The verifier's blind spot, stated plainly: it is good at **"is this fact in the store?"** and weak at **"is the fact used for the
right subject?"** In round 1 it marked plan-conflated claims verified. In round 2 it was sometimes too strict: it left "Maintouch
fixes schema, not just flags it" at `needs_review` when fact `60f378c3` supports it.

## 6. Claim grounding audit (round 2, 38 claims)

- **By type:** capability 22 (18 verified), numeric 9 (9 verified), integration 3 (3 verified), other 4 (0 verified, 3 ungrounded).
  All numeric claims are grounded, and no claim fell through to the deterministic "uncovered number" path.
- **By change type:** `update_stats` 11/11 verified; `add_aeo_answer` 16/22 verified. The AEO answers carry all 3 ungrounded claims
  and 3 of the 5 `needs_review` claims, which makes `add_aeo_answer` the riskiest change type in round 2. In round 1 it was
  `update_date_refs`: 0 of 4 claims verified.
- **Every non-verified claim, with its reason:**
  - structured-data h0, ungrounded ×3: third-party AI-engine behavior with no supplied source.
  - structured-data h4, needs_review: competitor framing ("not just flags it").
  - how-to-do-seo h0 and profound h3, needs_review: human review asserted for the wrong product surface.
  - does-google-penalize h2, needs_review: an implied claim of full automation.
  - profound h2, needs_review: "not billed separately" is an inference.
- **Spot check against the source pages:** I read all 8 non-verified claims and a random sample of 8 verified claims against their
  facts. Every sampled verified claim is supported by its fact. One sample (the LLM Readability claim) has a weak snippet, the
  UI-mock text "Content clarity score 5 pages below threshold", although its fact statement is exact. Snippet choice deserves a
  quality check in M2.
- **Cannibalization signal precision.** Round 1 attached target-query conflicts to every hunk (24/24), and single shared tokens like
  "seo" counted as overlap. Round 2 requires at least 2 shared tokens and moves query conflicts to run level. That leaves 6
  block-level conflicts across the 5 runs, and they are real cluster problems:
  - `structured-data-for-ai-search` vs `schema-ai-search-citation-guide` and `schema-markup-ai-citations`
  - `profound-aeo-vs-alternatives` vs `profound-alternatives` and `profound-ai-seo-what-it-does-and-where-it-falls-short`
  - `best-generative-engine-optimization-tools` vs `ai-seo-tools-compared`
  - `does-google-penalize-ai-generated-content` vs `how-to-optimize-content-for-perplexity-ai`

  These are consolidation candidates. A per-page refresh cannot fix them.

## 7. AEO findings (batch `9deccf6c`)

- **0/48 brand mentions and 0/48 citations of maintouch.com**, across all 8 buyer prompts and both engine families.
- The competitive set the engines name:

  | Competitor | Answers naming it (of 48) |
  |---|---|
  | Profound | 33 |
  | Peec AI | 30 |
  | Ahrefs Brand Radar | 25 |
  | Otterly | 20 |
  | Scrunch | 16 |
  | AthenaHQ | 14 |

  Top cited domains: ahrefs.com and semrush.com (36 each), peec.ai and tryprofound.com (29 each), otterly.ai (27).
- The prompt closest to Maintouch's positioning ("best AI SEO tools that actually *execute* content refreshes and technical
  fixes") returns Surfer, AirOps and Alli AI. Maintouch does not appear. That AEO gap is why best-geo-tools ranked first, and the
  round-2 draft for that page aims at exactly that query.
- **Caveats:**
  - Tool use and live web search were disabled for both engines (CLI constraints; codex search unsupported here). This measures
    *parametric* visibility, not live retrieval, which may understate a newer brand.
  - 3 samples per engine per prompt is enough to say "absent", not enough to compare rates.
  - Competitor extraction has a precision problem. GA4, Google Search Console, G2, Capterra and ChatGPT are counted as
    "competitors". M2 needs a category filter before these counts drive priorities.

## 8. Prioritization caveats

- **Staleness is near 0 for every blog post (about 0.01).** The site updates `lastmod`/`modified` on its posts constantly, so the
  date signal does not separate pages. Ranking is driven by the GSC fixture and the AEO gap.
- **The GSC signal is a seeded fixture on real URLs.** It is reproducible, labelled `fixture_replay` and never presented as real.
  The "CTR decline" and "striking distance" reasons the drafter cites are therefore synthetic. The `low_value_edit` judgments
  (internal links justified only by a generic CTR drop) partly reflect that. M2 must connect real GSC before priorities can be
  trusted.
- 0 pages were excluded by guards (lock, cooldown, run lock, cannibalization). The guards are unit-tested, but this run never
  exercised them on live data.

## 9. Product findings and decisions for the Observer

1. **Conflicting offer copy across the blog.**
   - 47/97 posts promise a 35-prompt free tier for a year. `/pricing` and every Brand Fact describe a 5-day trial at $149/month.
   - No `/free` page is among the 207 crawled pages, so I could not confirm whether it exists.
   - Either the blog is stale, or the pricing page and the Fact Store are incomplete.
   - The agent should not settle this one hunk at a time. Options:
     - (a) Keep offer copy locked (the current behavior) and raise one site-level "offer consistency" finding to the pricing owner.
     - (b) Allow offer edits in a separate approval lane that never auto-approves.

   I recommend (a) for M2, because it is cheap and safe.
2. **Cannibalization clusters (§6)** need a consolidate/redirect decision, which a refresh cannot make.
3. **Gate policy.** Today a page can pass with "revise" hunks inside it. Either auto-approval should require 0 revise/reject
   verdicts, or hunks should be approved individually. I recommend per-hunk approval, which the schema already supports through
   `review_status`.

## 10. Prompt and rubric adjustments

**v1 → v2 (applied in round 2; the rubric stayed frozen so scores are comparable):**

| Rule | Drafter (`DRAFTER_SYSTEM`) | Effect in round 2 |
|---|---|---|
| 9 | Scope every fact to its entity or plan | Plan conflation fixed |
| 10 | No "as of" stamps; never re-date third-party events | Freshness stamps gone, but year-stripping over-correction appeared |
| 11 | No redundancy; place the AEO answer *at* the question | Partial: still 3 redundancy flags |
| 12 | Sibling-page awareness and anchor text, with the top 8 competing sibling pages injected into the prompt | Anchor cannibalization gone |
| 13 | Quality over count | 24 → 19 hunks |

The verifier also gained two rules: grounding must match the subject, not just the fact; and claims about external engine behavior
need a supplied page as evidence. A literal `${"{diffBudget}"}` placeholder in the drafter prompt was also fixed.

**Proposed for v3 (not yet run):**

- "When removing an unsupported freshness assertion, keep the source's original year."
- "Never edit pricing or offer lines. If they contradict Brand Facts, report the contradiction in `summary` instead."
- Give add_aeo_answer a hard requirement: answer in ≤ 2 sentences, at the question, using only facts from the store or cited pages.
- Add a `title_meta` change type so striking-distance pages can get title and meta work.

**Rubric (changes go to v2 after measuring judge variance):**

- Add a "meaning-changing removal" check under factual_grounding.
- Make the gate require no "reject" verdicts and at most 1 "revise".
- First run the judge 3× on fixed drafts to measure its noise before changing thresholds.

## 11. Cost, tokens and latency

Ledger totals for the workspace across both rounds: **$23.32**, in 139 `llm_cost_ledger` rows.

| Purpose | Calls | USD | Notes |
|---|---|---|---|
| brand_fact_extract | 50 | 1.29 | sonnet, one call per source page |
| brand_profile_synthesis | 1 | 0.36 | |
| aeo_prompt_generation + competitor_extract | 9 | 0.06 | haiku |
| aeo_probe | 49 (1 failed, then fell back) | 7.48 | **$6.37 of the batch's $6.88 is a codex *estimate*** |
| draft_hunks | 10 | 3.86 | ≈ $0.39 per call |
| verify_claims | 10 | 4.09 | ≈ $0.41 per call |
| judge | 10 | 6.17 | opus, ≈ $0.62 per call: the largest refresh cost |

- **Per page:** about $1.39 per refreshed page (draft + verify + judge). The judge is 42% of that.
- **AEO:**
  - Claude engine: $0.51 for 24 probes, p50 20s.
  - Codex engine: about $6.37 *estimated* for 23 probes, p50 177s, p95 394s. It reported 4.9M input tokens, about 214k per probe.
    That is mostly the codex agent harness's own context, so the dollar figure is an upper-bound estimate, not a bill.
- **Caching does not reuse the brand context in CLI mode.** Each refresh call shows 65–102k cache-*write* tokens and only 1–2k
  cache-*read* tokens. `CliProvider` puts `cachedContext` (Brand Profile + Fact Store, about 80k tokens) in the user turn, so
  every call re-caches it.
  - `AnthropicProvider` already puts `cachedContext` in the system blocks with a cache breakpoint.
  - Fix for M2: pass `system + cachedContext` via `--system-prompt` in CLI mode, which makes the prefix identical across calls.
  - Expected effect: a large cut in refresh cost. Not measured yet, so I am not quoting a number.
- **CLI token accounting:** `inputTokens` counts only uncached tokens (about 2 per call). Cache reads and writes are in their own
  ledger columns, and cost is the CLI-reported `total_cost_usd`.
- **Latency per run (round 2):** drafting p50 41s (max 85s), verify p50 13s, judge p50 26s, wall clock p50 74s. AEO batch: average
  104s per probe, bounded by codex.

## 12. Risks and limitations

- **No auto-approval yet.** The 2/5 page pass rate, the judge noise and the gate-policy gap (§9.3) all argue against it.
- **Synthetic GSC.** Priorities and the drafter's "evidence signals" lean on fixture data.
- **AEO measures parametric answers only.** Live retrieval will differ.
- **The judge is the only check on removals and on subject fit.** It is one opus call with no measured variance.
- **Small sample.** 5 pages × 2 rounds supports qualitative error analysis, not statistically meaningful score deltas.

## 13. M2 readiness

Ready, with these carry-overs, in priority order:

1. Decide the offer-copy policy (§9.1).
2. Ship prompt v3 (§10).
3. Move to per-hunk approval and change the gate rule.
4. Measure judge test–retest variance.
5. Put `cachedContext` in the CLI system prompt.
6. Filter non-competitors out of AEO competitor extraction.
7. Connect real GSC.

The schema (17 tables), the state machine, the gates, the golden set and the negative controls are in place to measure each of
these.

## 14. Addendum (M2): M1 carry-overs applied

These changes land in M2. The M1 numbers above are unchanged and were not re-run.

- **CLI prompt caching.** `CliProvider` now sends `system + cachedContext` through `--system-prompt` and only the
  call-specific prompt on stdin, so the request prefix is identical across calls.
  - Measured with two real `claude -p` (haiku) calls sharing an 18k-token context:
    - call 1: 18,060 cache-write tokens, $0.0036;
    - call 2: **17,235 cache-read** and 825 cache-write tokens, **$0.00034** (about 10× cheaper).
  - **Measured on the real M2 smoke refresh** (`/blogs/schema-ai-search-citation-guide`, 3 calls, $1.36: judge $0.58,
    draft $0.39, verify $0.38):
    - cache reads were 80,743 tokens against 241,732 cache-write tokens, a 25% read share;
    - M1's 30 refresh calls (draft, verify, judge) had a 1.4% read share (34,582 read against 2,526,340 written).

    This is one run, not a controlled A/B. Draft, verify and judge use different system prompts, so most of the saving
    will come from repeated calls of the same kind across pages in a batch.
- **AEO competitor filter.** `nonCompetitorCategory()` in `aeo/stability.ts` excludes the own brand, analytics platforms,
  review sites, AI engines, community/media sites and infrastructure tools from `topCompetitors`.
  - The excluded names are reported in `excludedNonCompetitors`, each with its category.
  - Name variants now merge ("Otterly.AI", "OtterlyAI" and "Otterly.ai" → 26 runs).
  - On batch `9deccf6c` the top competitors are now Profound 33, Peec AI 30, Otterly.AI 26, Ahrefs Brand Radar 25,
    Scrunch AI 16 and AthenaHQ 14. Google Search Console, GA4, Capterra, G2 and ChatGPT are excluded.
- **Prompt v3** (`refresh-prompts@2026-12-04.v3`, rubric unchanged):
  - keep a source's original year when removing an unsupported freshness claim;
  - pricing and offer copy is locked: contradictions go to the run summary and to the site-level finding;
  - `add_aeo_answer` is at most 2 sentences, placed at the question.
  - Not yet evaluated on live pages: the next eval round measures it against v2.

## 15. Addendum (M2): site-level findings, measured on the seeded data (read-only)

Both findings come from deterministic code (`apps/api/src/health/site-findings.ts`) with no LLM. They are served by
`GET /api/workspaces/:id/health` and `GET /api/workspaces/:id/alerts`.

- **Offer copy: 40 of 97 blog posts, down from 47 in §0.**
  - The M1 count was a plain regex over all blog text. It also counted competitors' offers (for example "Profound has a
    7-day trial"), generic remarks ("free tiers usually cap output") and rows of row-per-tool comparison tables.
  - The M2 detector only counts claims it can attribute to Maintouch:
    - the sentence names Maintouch as the holder;
    - or it is written in the first person;
    - or it sits in a Maintouch section;
    - or it is a cell in Maintouch's column of a comparison table.

    Questions and negated lines ("no free tier") are skipped.
  - 45 posts contain offer language. 40 attribute it to Maintouch, and `/pricing` does not support it. The finding
    breaks this down by class:
    - free tier;
    - "free for a full year";
    - prompt quota (35 prompts on most pages);
    - trial length (consistent: 5 days, as on `/pricing`).
  - Policy (a) is unchanged: offer copy stays locked, and the finding goes to the pricing owner.
- **Cannibalization: 10 clusters.**
  - **4 clusters come from M1 run conflicts.** The 6 block-level conflicts in §6 merge into 4 URL clusters:
    - GEO/AEO tools;
    - Profound alternatives;
    - schema / structured data;
    - Google-penalty ~ Perplexity.
  - **6 clusters come from blog title/H1 overlap,** a signal M1 did not check:
    - brand-visibility tools;
    - AEO vs SEO;
    - Profound pricing;
    - cited in AI Overviews;
    - SEO funnel;
    - Fable 5 ~ Codex 5.5.
  - **Known false positive:** Fable 5 ~ Codex 5.5. These are reviews of two different products built on the same title
    template.
  - Treat clusters as items to decide on, not as defects. A dismiss action for findings is a natural M3 addition.
