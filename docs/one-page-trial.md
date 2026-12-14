# One-page trial · 13 December 2026

**No edit proposed. One offer still needs an editor.** The draft identified a gap in the available evidence. The page stays unchanged. The review inbox now shows the reason and links directly to the offer review for this article.

## What ran

The test used saved copies of the Maintouch homepage, pricing page and the 2,199-word article at `/blogs/seo-keyword-competitor-analysis`. All three were captured on 4 December. The article had no previous refresh in the source database. The test worked in a separate PostgreSQL database and allowed a 14-day snapshot age for this run only. It did not recrawl the site or connect Search Console.

The app used Codex CLI with `gpt-6-luna` and the existing ChatGPT login. The test supplied no API keys. The harness allowed six launches in ten minutes, with one launch per phase and no retries or repairs. The run stopped after drafting in 85.384 seconds. The daily limit feature was added after this trial, so the new counter starts at zero on this dataset.

## Measured usage

The harness read each CLI `turn.completed` usage event and compared the input, output, cache, purpose and elapsed time with the application ledger. All four rows matched. The CLI reported no cached tokens.

| Operation | Input | Output | Elapsed | Reference USD |
| --- | ---: | ---: | ---: | ---: |
| Extract homepage facts | 10,325 | 1,184 | 26.057 s | $0.02474625 |
| Extract pricing facts | 9,693 | 1,027 | 23.449 s | $0.02238625 |
| Assemble the brand profile | 11,792 | 1,249 | 28.452 s | $0.02723000 |
| Assess the article | 18,063 | 174 | 7.053 s | $0.02431875 |
| **Total for four launches** | **49,873** | **3,634** | **85.011 s** | **$0.09868125** |

**53,507 tokens** includes initial setup. The article consumed 18,237 tokens after setup. The inbox shows the article run. The website ledger includes all four requests.

The dollar column applies the project's [generic Codex reference rates](../apps/api/src/llm/pricing.ts). The arithmetic is `(49,873 × $1.25 + 3,634 × $10) ÷ 1,000,000`. These placeholder rates cannot tell us the actual API price of this model, a subscription charge, or how much quota remained. The requests may consume subscription allowance. The counters exclude development work and reviewer conversations. A larger run could incur different costs for verification, judging, repairs, retries and additional sources. This sample cannot price a full-site refresh.

## Editorial result

- The homepage and pricing page yielded 49 saved facts. In the latest saved text, 45 evidence snippets matched exactly. Four differed in spacing around the figures for search traffic, impressions, AI referrals and ranked keywords. Finding the figures alone does not prove attribution or causation.
- There were no measured search queries or AI answer samples for the article. The two references to 2025 concerned a historical study. There was no support for updating the year.
- The article described 35 prompts for one year in a free visibility tool. The saved pricing copy discussed a five-day plan trial. The terms may cover different products. The check found no matching pricing reference for those two article terms. The offer remains unresolved until someone can confirm its scope and dates.
- The model returned no edits. Claim verification, judging, approval and delivery did not run on this article. The separate automated journey exercised those workflow steps with fixtures and a local Git repository. No public change or search outcome was measured.

## Changes after the trial

The reviewer can inspect the unresolved offer without running a model. The original 28-day automatic pause still applies to this assessment while its page and profile are unchanged. A manual recheck needs confirmation. An offer note or an identical search sync does not reset the pause. [Newer drafts](editorial-pilot.md) record the inputs and can flag a newly available Search Console comparison for manual reassessment. This earlier draft predates those records.

A website can now set a daily model request limit at import or under **Runs & reliability → Costs**. It defaults to unlimited. Zero pauses new requests. The counter resets at 00:00 UTC and includes failed attempts, repairs and fallbacks. A ledger entry can aggregate several attempts. This is an application request limit. It cannot cap internal provider retries, token usage, charges or activity in other tools.

**Brand & rules → Fact store** shows the saved source and a quote match status. Retiring a fact creates a profile version and preserves history. Each subsequent drafting, verification and judging step checks current retirements, including on a run that started under an older profile. A request already sent cannot be recalled. Waiting edits with a direct citation cannot be approved or delivered while the fact is retired. Restore requires a matching saved quote and a reason. Editors still need to check free-form profile text and claims without an explicit fact reference. A fresh extraction may assign new IDs.

For a staged editorial test, use an authorized site, confirmed offer terms, a reviewer and a nonpublic destination. Check the final rendered page and links before enabling any public delivery.
