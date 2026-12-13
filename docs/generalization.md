# Generalized website workflows

Content Refresh now starts from a website URL instead of requiring the Maintouch seed. The existing crawler, claim checks, approval gate, publishing adapters and rollback flow remain the foundation.

## What changed

- First-run onboarding and an add/switch website control on desktop and mobile.
- Atomic workspace creation and queue submission. A scan pauses for input before any model use. The operator can inspect coverage, adjust the sitemap and select up to eight pages for brand extraction.
- Brand names can be extracted from the site's own text independently of a workspace label. The stored source domain always matches the website.
- Refresh prompt version `2026-12-13.v5` uses the site's industry, audience and language instead of assuming B2B SaaS, and does not invent unmeasured query or visibility signals. The judge rubric is unchanged.
- The [evidence checks](evidence-checks.md) flag claims that lose dates, price limits or plan restrictions. The inbox rechecks waiting drafts against saved evidence and available crawl data. Exact repeats of the original text are omitted before verification.
- Explicit Claude, Codex and Gemini local providers, structured-output validation, bounded subprocesses, cancellation, and readiness checks. Anthropic SDK and the original CLI pairing remain compatible.
- Manual, workspace-scoped AI visibility checks. A durable job retains its questions, answer-engine slots and batch ID; retry skips answers that already succeeded.
- Automatic batches can be empty. A page needs a search decline or AI answer gap of at least 0.10, or a qualifying striking-distance query. Age only affects rank. Manual selection still respects content locks and cooldowns.
- Search comparisons use the same four recent weeks for the property and up to eight preceding weeks, normalized to four. Comparisons require four consecutive weeks on each side and no gaps. Missing coverage suppresses decline signals.
- Saving edited text removes automatic approval and hides verification for the earlier wording. To sign off, approve the exact saved text individually. Existing unsigned edits need the same confirmation. Preview and publication apply both original and current locks. Bulk approval requires all checks to pass, no unresolved claims and an explicit judge acceptance. Legacy bulk overrides return HTTP 400.
- A replay with no executed cases is untested. Skipped suites cannot produce an overall pass by themselves.
- Refresh candidates include editorial articles, resources/documentation and individual research pages. An AI visibility batch and Search Console data are optional. Core pages remain locked.
- A run can explicitly finish as `no_changes`, with a durable explanation, no publishing and no verifier/judge calls. Automatic ranking respects its cooldown while the source snapshot/profile remain unchanged; an explicit manual override remains available.
- Website settings can rename a workspace, change its same-origin sitemap, and select an independent local or GitHub destination. New websites default to local mirrors. Publication retries and rollbacks retain the original target.
- Remote publishing refuses repository drift, preserves existing YAML/TOML front matter and line endings, and refuses a rollback that would overwrite later edits.
- Refresh context keeps the visibility batch and Search Console source used for ranking. Retry summaries retain all paid probe attempts, including failed attempts.
- Generic route classification, bounded sitemap traversal, and internal-link discovery when a sitemap is absent.
- Locale-prefixed protected routes, legacy HTML charsets, CJK/Thai word segmentation, Indic combining marks and international content filenames receive explicit coverage.
- Public network checks, pinned DNS resolution, redirect checks, response-size limits, and local-only API binding by default.
- Concurrent API/worker starts share atomically created encryption and OAuth-state secrets. Neutral storage/key environment names retain compatibility with previous installations.
- Shared example benchmark rounds are labelled separately from workspace results.
- Portable database defaults, optional PostgreSQL Compose service, generic `pnpm crawl`, and read-only `pnpm setup:check`.
- Five additive migrations (eight total), migration-hash checks, bounded integration-test concurrency, and CI with a seed-independent browser suite.

The original findings, source CSV, screenshots and evaluation artifacts remain unchanged. The original README is preserved as [the Maintouch case study](maintouch-case-study.md). The old `m1:run` command remains an explicit, site-specific reproduction tool and retains its blog-only ranking scope.

## Added API routes

All routes are under `/api`. Errors use the existing `{ error: { code, message, details? } }` envelope.

| Method and path | Request | Result |
| --- | --- | --- |
| `POST /workspaces` | `{ siteUrl, name?, sitemapUrl? }` | `201` with workspace ID and queued setup status |
| `GET /workspaces/:ws/onboarding` | — | Setup phase, page count, profile ID, job ID and error |
| `GET /workspaces/:ws/onboarding/preview` | — | Coverage, excerpts, source eligibility, suggested sources and requested article |
| `POST /workspaces/:ws/onboarding` | `{}` or `{ sitemapUrl }` | Scan without model calls. Active and completed setups return their current state |
| `POST /workspaces/:ws/onboarding` | `{ sourceIds }` | Build the profile from 1–8 distinct, readable pages from the current import |
| `POST /workspaces/:ws/brand/locked` | `{ profileId, pageId, contentHash, anchor, locked, reason }` | Version a profile lock. A null anchor selects the entire page. Automatic locks cannot be removed |
| `POST /workspaces/:ws/brand/offers` | `{ pageId, evidenceHash, previousId, decision, note }` | Save a pricing review. Use a null previous ID on the first review. Changed evidence or decisions return 409 |
| `POST /workspaces/:ws/aeo/questions` | `{ questions, expected }` | Save 1–5 customer questions. Pass the current ordered question IDs as `expected` |
| `PATCH /workspaces/:ws/settings` | Existing settings plus `name`, `sitemapUrl`, `github: { mode, repo?, baseBranch?, contentDir? }` | Updated settings; origin is immutable and GitHub credentials are never accepted or returned |
| `GET /workspaces/:ws/aeo/probe` | — | Latest probe status and answer counts; expected volume when idle |
| `POST /workspaces/:ws/aeo/probe` | `{ runsPerPrompt?, requestId?, questionIds? }` | `202`; starts a bounded batch, or returns the existing active batch |
| `POST /workspaces/:ws/aeo/probe` | `{ retryBatchId }` | `202`; resumes failed slots in the latest batch with the original sample count |

Website creation accepts a public HTTP(S) origin or a page path on that origin. The UI removes tracking parameters and fragments. The API rejects credentials, queries, fragments, private addresses, and off-origin sitemap URLs. Duplicate sites return `409 workspace_exists` with the existing workspace ID. Setup and probe requests require a running workflow engine.

Setup progresses through `pending`, `queued`, `crawling`, `preview`, `extracting_brand` and `ready`. A `failed` job can be retried.

Probe phases: `idle`, `queued`, `running`, `completed`, `partial`, `failed`. A new set contains five questions; existing active questions are capped at five. Each question uses the configured answer engines and one to three samples. A retry cannot change its sample count.

`GET /health` adds `llm.readiness`: provider, status (`ready`, `unavailable`, `unverified`), executable availability, authentication status and an actionable detail. The checks do not generate model output or report subscription allowance.

## Current behavior

- Search ranking and drafting only read live rows from the last successful snapshot, up to seven days old. After migration, run a new sync to establish the first snapshot. Partial responses at the row cap cannot replace it. Similar page titles and proposed topics are review hints. Shared Search Console queries appear separately.
- Visibility counts reflect sampled answers with browsing off. Automatic prioritization requires at least two successful samples per slot with consistent models and no errors or fallback. Mention counts do not measure sentiment, referrals or public rankings.
- A changed article, pricing page or pricing fact invalidates its prior offer review. Export includes one row per flagged page with the last decision and whether it needs review again. The detector scans blog posts by default. Owners must check attribution and offer dates.
- The UI sends the preview token back on confirmation. The server checks the target and revision. GitHub preview reads the current repository file, including front matter and line endings. Webhook retries and rollbacks stop if the destination changes. None of these receipts establish public deployment.

See the [13 December verification report](verification-2026-12-13.md) for the current results, migration steps and limitations.

## Earlier verification approach

The original baseline passed 804 tests and typechecking before edits. Verification of the generalized version includes:

The earlier unit and integration run recorded **962 tests passed** (128 shared, 667 API, 167 web). Typechecking reports zero errors or warnings; the production build passes. An earlier complete Node 22.24 checkpoint passed all 953 tests present at that point. The remaining checks below include both real executions and explicitly identified fixtures.

The earlier seed-independent browser suite passed **9/9** scenarios, including website settings, partial-probe retry, keyboard operation and no-change results. An earlier legacy browser suite passed 23/23 on a disposable restored database. A later expanded legacy run was interrupted by host-clock jumps (22 passed, two timed out, one dependent rollback test skipped); it is not reported as a clean final legacy run. The real-git publish/rollback integration tests passed in the final API suite.

- Fresh PostgreSQL database creation and all migrations, without the Maintouch seed.
- Full shared/API/web unit and integration tests against that fresh database.
- Real PostgreSQL and pg-boss setup tests covering failure, restart-safe checkpoints, duplicate requests, workspace isolation and refresh to `awaiting_approval`.
- A probe test with successful and failed answers, followed by a retry that runs only failed slots, even after the active question set changes.
- Browser coverage of onboarding, switching, failure recovery, five views, and approve/publish/rollback on a disposable seed clone. Teardown compares the original seed row for row.
- A real public crawl of `https://example.com`, which has no sitemap, through the checked network transport.
- An authenticated Codex structured-output smoke call. The adapter validates the returned object against its schema; any displayed USD amount is an estimate, not a subscription charge.
- Actual Gemini CLI execution against a loopback protocol fixture with temporary credentials, verifying stdin, output parsing and disabled tool access without external inference.
- Typechecking, Svelte diagnostics, production build, and whitespace checks.
- A clean, frozen-lockfile install and the complete test suite on Node 22.24 as well as the installed Node 26 toolchain.
- Independent desktop/mobile accessibility checks, 320-pixel reflow and keyboard navigation, including no-change runs and website settings.

The Compose configuration is validated locally. Docker's daemon was unavailable during verification, so PostgreSQL launch itself was tested using the installed PostgreSQL service rather than a Docker container.

## Deliberate boundaries

This is a local, single-operator tool. Workspace separation is not hosted multi-tenant authentication. Do not treat the API as a public shared service. Normal setup binds it to loopback and rejects browser writes from unconfigured origins.

The crawler reads server-rendered HTML. It does not execute arbitrary website JavaScript, and a bounded crawl may omit content. Source facts and review decisions remain necessary; a successful setup does not establish that every claim on the website is true.

CLI readiness checks establish installation and, where supported, local login state. They do not guarantee remaining quota or access to a chosen model. Gemini login is reported as unverified until a real call succeeds. Existing CLI authentication settings decide whether a subscription or API credentials are used.

Codex and Gemini may load global instructions from their CLI authentication home even when project discovery and optional memory are disabled. For neutral benchmarks, use a dedicated worker OS account with clean global instructions. This follows the [Codex global-instruction loader](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/core/src/agents_md_manager.rs) and [Gemini context-file behavior](https://geminicli.com/docs/cli/gemini-md/). Credentials stay managed by each CLI. Codex does not expose a supported output-token cap; timeout and capture limits still apply.

International text handling is improved, but deterministic numeric/date extraction is still strongest for ASCII numerals and English date formats. Human source review remains necessary for other numeral systems and unusual content formats.

AI visibility checks run with browsing and tools disabled. They measure sampled model responses, not live Google results or all consumer AI products. Search Console fixtures remain labelled synthetic and are not automatically created for new websites.

Retries use persisted checkpoints. If a worker stops after receiving a model answer but before recording it, the unrecorded call may be repeated; exactly-once external model execution is not guaranteed.
