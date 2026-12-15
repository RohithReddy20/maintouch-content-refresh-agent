# Two-article editorial pilot

14 December 2026 · Based on `3220d71` · Draft, verification and judging only

## Review the articles before reading the results

Run `pnpm pilot:paired` and give only `.data/reviews/editorial-pilot/paired-review.html` to someone who has not seen the criteria or findings. The file works offline and hides the model identity, scores, verification outcomes, costs and expected decisions. There are no model requests. Reloading clears both passes.

1. Read each recommendation against the original article and supplied help text. Pick a decision and optionally explain it. **Download first pass** saves a separate copy if needed.
2. Choose **Lock and start pass 2**. The file keeps the first decisions and notes unchanged and clears the form. Review the same recommendations again with the inbox comparison and input controls. The controls use the same components as the app. The input counts are reconstructed from the [pilot setup](../apps/api/src/scripts/editorial-pilot.ts) because the original runs predate the stored counts. The [two quote pairs](../evals/editorial-pilot/comparisons.json) come from the saved run. The build checks them against the frozen text.
3. Choose **Download both passes**. The resulting `editorial-comparison.json` contains the article titles, choices, notes, distinct comparison counts per article and packet and format versions. No identity or timing fields are collected. Inspect any free-text notes before sharing. The file sends nothing.

Run `pnpm pilot:results path/to/editorial-comparison.json` on a returned file. The command checks the format, both decisions for each article and the comparison counts. It prints the choices and how often they changed, keeping note text out of the terminal. Read the notes in the JSON to understand why. The original `pnpm pilot:review` still builds the single-pass `review.html`. Its export and **Download first pass** both produce `editorial-decisions.json`, which cannot stand in for a completed pair.

**No independent review has been collected yet.** The case author assessed the results below. A reviewer may notice something simply by reading an article twice. A changed decision or opened comparison alone cannot establish that the interface helped. These two cases are unsuitable for measuring accuracy on unseen articles.

## What happened

**One useful correction still needed an editor. The other article was correctly left alone, but the explanation overstated the available evidence.** Both cases used invented websites. No web traffic, deployment or business outcome was measured.

| Article | Observed result | Editorial assessment |
| --- | --- | --- |
| Pineframe · Send the shortlist to your client | One proposed edit. The verifier found two supported claims. The judge scored it 4.5/5 and the app allowed approval. No one approved or delivered it. | Partial. It corrected the expiry from 14 to 7 days and replaced the instruction to extend the link with the correct replacement workflow. It never explicitly stated that the existing link cannot be extended. This was part of the prewritten criteria. |
| Quarrynote · Record a date you cannot verify | No edits. The article and historical 2019 example stayed intact. Verification and judging did not run. | The decision fits the source. The explanation said it checked measured search and answer-engine evidence. Neither was supplied. |

Both locked sections stayed intact. An editor could resolve the first omission with the following wording, grounded in the provided help page.

> Open the shortlist and select Share. Pineframe review links expire after 7 days and cannot be extended. If the client needs more time, create a new review link from the same shortlist.

The [cases](../evals/editorial-pilot/cases.json) and [criteria](../evals/editorial-pilot/criteria.md) were hashed before running the models. Each independent session received only the material for its own step. The expectations stayed outside those inputs. Profiles and three verbatim facts per site were supplied up front. The different steps used the same model family. There was no separate human or independent model review. The [observations](../evals/editorial-pilot/observations.json) were saved and hashed after the run.

## Measured model usage

The app requested `gpt-6-luna` through a Codex CLI logged in with ChatGPT. Only HOME and PATH were passed through to the CLI. The app supplied no API key. The four CLI completion events matched the ledger by input, output and cache counts. The app made no repair or retry requests. No cached tokens were reported.

| Article and step | Input | Output | CLI time | Reference USD |
| --- | ---: | ---: | ---: | ---: |
| Pineframe draft | 10,865 | 340 | 13.122 s | 0.01698125 |
| Pineframe verification | 9,317 | 228 | 8.608 s | 0.01392625 |
| Pineframe judge | 9,784 | 445 | 13.048 s | 0.01668000 |
| Quarrynote assessment | 10,893 | 143 | 6.822 s | 0.01504625 |
| **Total** | **40,859** | **1,156** | **41.600 s** | **0.06263375** |

The full draft through judging consumed **30,979 tokens**. The no-change assessment consumed **11,036 tokens**. Together they consumed **42,015 tokens**. A configured reference rate of $1.25 per million input tokens and $10 per million output tokens yields `(40859 × 1.25 + 1156 × 10) / 1000000`. These are [placeholder rates](../apps/api/src/llm/pricing.ts). The figures cannot establish a provider charge, current API pricing or the amount of subscription allowance used. They exclude setup, developer work and planning conversations. Even articles of equal length can require different steps.

## Changes prompted by this pilot

- On newly drafted runs, the app records facts supplied, search coverage and matched answer sample counts. For no-edit runs, the inbox and timeline display the same saved inputs before the unverified explanation. The timeline links directly to the assessment. On other runs, open the run details. Earlier drafts, including these original pilot runs, show that inputs were not recorded.
- **Compare wording** highlights textual differences between the saved quote and the associated draft sentence. A difference can be a harmless paraphrase. Check the restriction and the surrounding source before deciding. The comparison uses the existing sentence match, which can be approximate. It does not override a review decision.
- If a later Search Console sync gives the latest unchanged assessment a usable comparison, the app shows both periods. A longer earlier period is scaled to four weeks. The cooldown still applies. Starting a new check requires manual confirmation. The browser tests used fixture search data.
- These changes leave the prompts and approval rules unchanged. They help editors catch gaps. They do not establish an improvement in model accuracy.

### Later review warnings

The live app now flags some explanations that mention checking search or AI answer evidence absent from recorded inputs. It also highlights a verified quote when the draft copies the opening clause and stops immediately before a restriction. The checks use English wording patterns and can miss equivalent phrases. A warning points the editor to the source and has no effect on eligibility. The [synthetic controls](../apps/web/src/views/inbox/evidence-warnings.test.ts) cover examples with and without warnings.

The two-pass file retains the original tools for this pilot. Its reconstructed counts and the original offline recommendations are excluded from these later warnings. Decisions collected with that file cannot measure the added warnings.

## Optional live rerun

The offline files above are sufficient for reviewing these results. The following separate command consumes ChatGPT allowance. It requires a logged-in CLI, the named model, a local PostgreSQL role that can create databases and the extensions used by the app. Run from the repository root. Set the port to match the local installation.

```sh
(
  set -eu
  port=5432
  database="mt_pilot_$(date +%s)_$$"
  createdb -h 127.0.0.1 -p "$port" "$database"
  trap 'dropdb -h 127.0.0.1 -p "$port" "$database"' EXIT
  export DATABASE_URL="postgresql://127.0.0.1:$port/$database"
  pnpm db:migrate
  pnpm --filter @maintouch/api exec tsx src/scripts/editorial-pilot.ts --use-chatgpt
)
```

The script refuses an existing workspace, sets each website’s daily request limit to four and allows at most eight CLI launches across both cases, including repairs. Each pipeline step gets one attempt. These limits do not cap tokens or the provider’s internal work. The script uses no crawler, scheduling worker or publication destination. New run details and token counts go to a timestamped directory under `.data/reviews/editorial-pilot/`. Repeating the command leaves the frozen observations unchanged.
