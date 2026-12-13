# Content Refresh · Local verification

13 December 2026

The [one-page trial](one-page-trial.md) used saved pages and four live model requests. An end-to-end trial on an authorized staging site is still open. Keep scheduled editing and public delivery off during the trial.

## Changes a reviewer can verify

| Area | What to try | Expected result |
| --- | --- | --- |
| Offline sample | Open `apps/web/dist/sample.html` with the browser offline. Review each edit, revisit a decision and reset. | The original passages and pricing FAQ remain visible. No website, server or model is needed. In the app, Escape returns to the form with entered values intact. |
| Edit export | Preview a file, retire a cited fact in a second tab, then download. | The first download stops and shows updated evidence. The next file exactly matches the new preview. The other edit and internal notes stay out of the file. |
| Search disconnect | Cancel, then confirm for one website. Simulate delayed Google responses. | Cancel makes no change. Disconnect clears local tokens and stops automatic sync. Earlier consent links, token refreshes and late results cannot reactivate the connection. Stored historical queries stay out of new model inputs. |
| First visit | Open the sample review, then import a public article and leave before choosing sources | The website retains its scan. No model calls occur until profile creation. Older pages, blocked paths and failed requests are distinguished from the current import. |
| Model usage | Choose two source pages | The plan shows three calls before retries. Changing sources updates the count. The model must be available to start extraction. |
| Spending limit | Set zero, then set a daily limit of three before creating a two-source profile | The app blocks setup at zero. Three requests complete setup in the test fixture. The next refresh is refused until capacity is available. |
| Fact decisions | Retire a cited fact in another tab after approving an edit | The first tab disables publication. The server also checks at delivery. Restoring the quote with a reason unblocks the edit. |
| Editorial controls | Lock a section from Brand & rules in another tab | The waiting edit loses eligibility. The active profile gains a version with the reason. Removing a page lock preserves individual section locks. Crawl protections remain in place. |
| Offer review | Open Site problems and review one of the flagged pages | A reviewer can mark offers valid, expired or unresolved and provide a source. Changed evidence reopens the decision. The CSV retains the last decision and its current status. Saving a review never updates pricing or sends a message. |
| Search | Compare a missing week, old snapshot and current sample | Missing weeks suppress decline comparisons. A live snapshot older than seven days stays out of ranking and drafting. Shared search queries require matching observations in the same accepted snapshot. The UI distinguishes a click loss from a decline in position-adjusted click-through rate. |
| Visibility | Save two customer questions, then sample two answers per engine | Saving uses no model calls. With two engines and two samples, eight answers are requested. Single samples, errors, fallbacks and mixed models within a slot do not qualify for automatic ranking. |
| Website settings | Edit the name, delivery default and schedule on different tabs. Save with an invalid schedule. | A single form keeps each edit and returns focus to the invalid field. A corrected save sends only changed fields for that site. |
| Source check | Compare a GitHub file before approving | The button explicitly requests a read. A missing file, a different body and a matching body show different results. No deployment claim follows from a match. |
| Stale drafts | Change the saved page after drafting | Editing, sign-off, bulk approval and publication are blocked. Confirming closure moves the draft to Rejected without new rules or evaluation cases. |
| Partial delivery | Approve one edit, leave one unfinished and change its wording in a second tab | The old confirmation is refused. A new preview shows the saved wording. Confirmed omissions remain in the read-only review history after reload. |
| Delivery | Review the destination and exact file change, save to the local mirror and revert | The inbox reflects the rollback. A new revision can be started. A GitHub pull request or webhook receipt requires separate deployment verification. |
| Reassessment | Change the active profile after a no-change decision | Its assessment cooldown no longer blocks a new review. An independent publication cooldown can still apply. |

## Checks run

| Check | Result | How it was isolated |
| --- | --- | --- |
| `pnpm typecheck` and `pnpm build` | Passed, zero Svelte warnings | Local toolchain |
| `pnpm test` | 1,048 passed across shared (157), API (716) and web (175) | Fresh PostgreSQL database, mocked model calls |
| `pnpm e2e:generalized` | 19 passed | Chromium with browser network fixtures |
| `pnpm e2e:journey` | 2 passed | Offline sample and an empty database, real API, worker, queue, two tabs and local Git. Website responses and model outputs were fixtures. |
| `pnpm e2e:recovery` | Passed | Repeats the same journey, then restores a second local database and fixture key. Workspace hashes, decryption, Git integrity and the main commit matched. The two browser cases repeat the journey suite and are counted once. |
| `flow.spec.ts`, `harness.spec.ts` and `views.spec.ts` | 19 passed | A temporary clone of a restored 207-page dataset. The seed hash matched after teardown. This includes browser guard self-tests. |
| Drizzle schema | Eleven migrations applied to an empty database. Schema check passed. A second generation produced no further changes. | Local disposable database and temporary migration output |
| Mobile and desktop | No document or main-panel horizontal overflow observed at 320, 390 and 1,360 pixels on the answers, priorities, site findings and pricing-review screens. New checks at all three widths covered the practice review, single-edit download and disconnect confirmation. The trial also covered the assessment, manual recheck, cost ledger, daily limit and fact review at all three widths. | Chromium with saved pages |

Search Console tests used a local substitute for Google and temporary workspaces. No real account was connected or disconnected. A missing or changed GitHub source was tested against local GitHub fixtures. The browser used mocked comparison responses. Stale checks use the most recent saved page. No background live-page check was added.

The test harness recorded zero model requests during scan, three mock requests for two sources and a profile, and no additional model requests for preview, delivery or rollback. The new browser journey has a separate confirmation before drafting. This measures request counts, not subscription usage, tokens or an API bill.

## Before using an existing installation

Back up the intended database and run `pnpm db:migrate` with its `DATABASE_URL`. Migrations 0005 through 0010 add crawl coverage, accepted search snapshots, pricing reviews, daily model limits, versioned fact retirements and Search Console connection versions. The [recovery guide](local-recovery.md) covers the database, keys and local mirrors. The original local installation was left untouched. Sync any live Search Console property once. Historical rows without a snapshot ID no longer feed ranking.

## What remains open

- A live trial needs a site the operator can edit, an agreed article, current business facts and a reviewer. Check the staged result against the public page, including metadata, links and rendered layout.
- GitHub and webhook behaviors were tested with fixtures. No external pull request, deployment, notification or live search sync occurred.
- An answer mentioning a domain does not establish a recommendation, a verified citation or live search visibility. The current checks establish workflow behavior. A fresh, blinded model-quality evaluation needs a provider, a sample and a spending limit.
- Search signals do not establish revenue impact. The offer detector focuses on blogs and selected terms. Human attribution, eligibility and expiry checks are still needed.
- Changing the text of stored facts, versioning buyer-profile corrections and rebuilding a completed profile while preserving all owner decisions remain separate work. International route protection is pattern-based. JavaScript-only websites and unfamiliar localizations still need review.
- The application is local and single operator. Worker uptime, data retention, backup policy and outcome tracking need explicit decisions before routine production use.
