# Two-article editorial pilot

14 December 2026 · Based on `3220d71` · Draft, verification and judging only

**One useful correction still needed an editor. The other article was correctly left alone, but the explanation overstated the available evidence.** Both cases used invented websites. No web traffic, deployment or business outcome was measured.

## Review the articles before reading the results

Run `pnpm pilot:review` and open `.data/reviews/editorial-pilot/review.html`. The file works offline. It includes the original articles, help text, and the recommendations. Select a decision on each article to download the decisions as JSON. The file keeps choices in the current tab and sends nothing.

The file excludes the model identity, scores, verification results, costs and expected decisions. Give only this HTML file to a reviewer who has not seen the criteria. No independent review has been collected yet. The author of the cases also assessed these results. These two cases are now examples for review, unsuitable for measuring future improvements on unseen data.

## What happened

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

- On newly drafted runs, the app records facts supplied, search coverage and matched answer sample counts. The no-edit screen separates those records from the generated explanation. For other runs, open the run details. Earlier drafts, including these original pilot runs, show that inputs were not recorded.
- **Compare wording** highlights textual differences between the saved quote and the associated draft sentence. A difference can be a harmless paraphrase. Check the restriction and the surrounding source before deciding. The comparison uses the existing sentence match, which can be approximate. It does not override a review decision.
- If a later Search Console sync gives the latest unchanged assessment a usable comparison, the app shows both periods. A longer earlier period is scaled to four weeks. The cooldown still applies. Starting a new check requires manual confirmation. The browser tests used fixture search data.
- These changes leave the prompts and approval rules unchanged. They help editors catch gaps. They do not establish an improvement in model accuracy.

## Optional live rerun

The offline file above is sufficient for reviewing these results. The following separate command consumes ChatGPT allowance. It requires a logged-in CLI, the named model, a local PostgreSQL role that can create databases and the extensions used by the app. Run from the repository root. Set the port to match the local installation.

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
