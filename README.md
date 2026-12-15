# Content Refresh

A local content review app for your own website. Add a public website, build a source-backed brand profile, find pages worth refreshing, and review small edits before publishing. Use a logged-in Claude, Codex, or Gemini CLI on your machine, or an Anthropic API key.

Built with TypeScript, Hono, Svelte 5, PostgreSQL and pg-boss. This grew out of a Maintouch work sample; its [original findings and architecture](docs/maintouch-case-study.md) remain available as a historical case study.

## Try two edits offline

Run `pnpm install` and `pnpm sample`, then open **`apps/web/dist/sample.html`** in a browser. This self-contained file needs no database, website, API server or model account. The opening screen in the app offers the same exercise under **Try a sample review**.

Compare each suggestion with its source, decide whether to keep it, then read the explanation. The original passages are from the 4 December 2026 Maintouch crawl. The suggested edits are examples. Reset or close the sample to clear your choices.

## Start locally

You need Node 22.12+, 24, or 26+ (as specified in `engines`), the pnpm version in `packageManager`, Git and PostgreSQL with pgvector. You can scan a website and inspect the sample review before configuring a model. Brand extraction and drafting require a supported provider. Docker is optional; the supplied Compose file provides PostgreSQL and its required extensions.

```sh
pnpm install
cp .env.example .env
# Edit .env: choose LLM_PROVIDER=claude, codex, gemini, or anthropic.
# Sign in using that CLI on this machine, or set ANTHROPIC_API_KEY for anthropic.
docker compose up -d --wait
set -a; . ./.env; set +a
pnpm db:migrate
pnpm setup:check
pnpm dev
```

Open **http://localhost:5173** and choose **Add website**. The API listens on `127.0.0.1:3001`. The Compose database listens on `127.0.0.1:5433`, so it can coexist with a local PostgreSQL installation on port 5432.

Already have PostgreSQL? Set `DATABASE_URL` to your database and skip Docker. For an existing installation, run `pnpm setup:check` first and follow [Local backup and recovery](docs/local-recovery.md) before starting the API or applying migrations. The database role needs permission to create the `pgcrypto`, `pg_trgm`, and `vector` extensions. Changing the default URL does not move existing data.

Environment files are not loaded automatically: export `.env` as shown above in the shell that runs the app. The CLIs run on the API host, using that machine's login. A browser never receives CLI credentials.

## Using a website

1. **Enter a website or article URL.** Try the sample review on the opening screen or enter a public address such as `https://example.com/docs/getting-started`. You can specify a name and same-origin sitemap.
2. **Review the import.** The scan makes no model calls. Check which pages were imported, protected, skipped or unavailable. A specific article appears first. You can change the sitemap and rescan.
3. **Choose sources.** Select one to eight readable pages. Building a profile normally uses one extraction call per selected page and one synthesis call. Retries can increase usage. Check the resulting facts. In **Brand & rules → Locks**, protect a page or section before drafting.
4. **Choose a page.** Open the imported article directly or review priorities. Search Console is optional. New websites have no sample traffic. Live search data older than seven days is excluded from ranking and draft context.
5. **Check AI answers if useful.** Save up to five customer questions or let the model generate them. Review the answer request count before starting. Browsing is off. A mention can be negative or just a domain name. Only repeated, comparable samples can influence automatic ranking.
6. **Review the proposal.** Check the evidence and approve, edit or reject each change. Sign off on any wording you edited. A draft based on an outdated saved page can be closed without adding feedback. For a GitHub repository, use **Compare source file** before approval to check the configured Markdown path and branch. A run may finish with **No edit proposed**. For possible pricing discrepancies, use **Brand & rules → Site problems → Review offers** to record a decision or export a CSV.
7. **Preview the destination and confirm delivery.** New websites use a local Git mirror. **Website settings → Publishing** also supports GitHub and webhooks. If any edits lack approval or rejection, finish reviewing them or confirm that they will be left out. The review closes and the omitted wording stays in history. Remote Markdown updates require an existing, matching file. A local save, a pull request and webhook acceptance are separate outcomes. Verify deployment on the public site separately. Rollback uses the original destination.

### When a review needs attention

Use **Page title or path** to search within the selected inbox filter. Press **Search** or Enter to submit. **Older** and **Newer** move through groups of 50 runs, newest first. The Awaiting view ranks drafts within each group. The selected page, filter and submitted search are part of the browser link. **No edits** shows completed assessments that recommended no change. **Failed** shows runs that stopped with an error.

- Open a claim to see its quote. If the saved page contains one exact match, expand the passage or compare the table columns. Check the wording against the source, particularly the plan, price, dates and who does the work.
- **Review & sign off** asks what you checked. The note stays with the decision. A changed source, retired fact or edited sentence can require another sign-off. Approving an exception leaves the warning visible.
- If the last page scan failed, choose **Set up a rescan of this page**, check the address and press **Crawl 1 URL**. The link alone makes no request to the website. A successful scan of the same content reopens review. Changed content requires a fresh draft.
- For a failed refresh, open **Saved error** or **View run timeline**. When a step failed before review, you can open a separate refresh confirmation after resolving the cause. If another run is active, open it instead. If delivery was attempted, check the destination and delivery records before doing anything that could send the change again.
- A second tab can change the same edit. Compare both versions and choose whether to keep your text before saving again. Whole-draft approval, delivery and rejection pause while an edit form is open. Choose **Finish edit** to return to it. If a save loses its reply, the app checks the server for a matching version.
- Leaving an unfinished review or website settings asks you to confirm before discarding changes. Opening settings over a review keeps the draft in place. Unsaved text stays in this tab’s memory. Save or copy it before reloading or closing the tab, since browsers can suppress exit warnings.

### Archive or restore a website

In **Website settings**, choose **Archive website** and confirm the site name. Wait for active work to finish first. Unfinished drafts can remain in the inbox. The archive keeps pages, review history, connections and credentials. It blocks new work and pauses weekly refreshes and daily Search Console syncs.

Open the archived website from the website picker to read its history or restore it. Both schedules stay off after restoration. Enable them separately if needed. Use **Disconnect** before archiving if the saved Search Console credentials should be removed.

### Check what the draft used

Open **Check sources** on an edit and select **Compare wording** to see how the draft sentence differs from the saved quote. Look for missing conditions or limits. The comparison appears when a quote can be matched to a draft sentence and the two differ.

If a draft copies the start of a verified quote and stops just before an explicit limit, **Show this quote** takes you to the passage. A similar warning points out an explanation that refers to measuring search data or AI answers when the saved inputs contain none. These are narrow English wording checks. They can miss paraphrases or flag an innocent mention. Both leave the stored text and approval rules intact.

**No edit proposed** shows the inputs supplied at draft time above the unverified explanation. The inbox and **Runs & reliability → Timeline** use the same saved counts. Older runs may have no record. If Search Console later provides enough weeks to compare, the latest assessment in the inbox can show those periods alongside the original inputs. This does not start another refresh. **Check again** opens a confirmation before the app uses model requests.

### Ask someone to check one edit

In the inbox, select **Export edit**. Add a question and inspect the text before downloading it. The file includes the original and proposed wording, the review status, and available evidence. The app checks the saved edit again before downloading. If it changed, review the updated preview first.

The file is local. It contains website content and can contain unpublished wording. The app omits unrelated edits and private review notes, strips query parameters from web links and hides some common credential and local path patterns. Read the preview before sharing. It cannot detect every sensitive detail.

### Disconnect Search Console

Go to **AEO & priorities → Page priorities → Search Console and data source → Disconnect**. Confirm the website and property. This clears the local credentials for that website and stops its live syncs. It leaves other websites and Google account permissions alone. Changing the selected data source alone keeps the connection.

Past reviews and imported rows remain stored locally. Live rows stop contributing to new drafts and rankings until you reconnect and sync. Requests already sent cannot be recalled. Disconnecting does not remove text from previous drafts, exports or backups.

### Import limits

The crawler follows robots rules, uses a bounded sitemap walk, and falls back to internal link discovery when a sitemap is absent. The default crawl cap is 250 pages with up to 25 integrations. Common `/blog`, `/blogs`, `/articles`, `/news`, `/insights`, dated WordPress, product, docs and legal routes are recognized. Recognized pricing, legal and conversion routes stay locked. HTML and sitemap responses are limited to 5 MiB. Private and reserved network destinations and off-site redirects are refused.

To import a site without using any model calls:

```sh
pnpm crawl --site=https://example.com --name='Example' --max-pages=100
pnpm crawl --help
```

This only imports pages. Open the workspace in the app to finish brand setup.

## Model providers

| `LLM_PROVIDER` | Uses | Setup |
| --- | --- | --- |
| `claude` | Claude CLI for generation and AI visibility | Install Claude Code, then `claude auth login` |
| `codex` | Codex CLI for generation and AI visibility | Install Codex, then `codex login` |
| `gemini` | Gemini CLI for generation and AI visibility | Install Gemini CLI, then run `gemini` to sign in |
| `anthropic` | Anthropic API for generation; existing paired visibility engines | Set `ANTHROPIC_API_KEY` |
| `cli` | Original Claude/Codex visibility pairing | Claude CLI required; Codex optional |

When the provider is unset, an Anthropic API key selects the SDK; otherwise the original CLI mode is used. Set an explicit provider to keep all work on that selected CLI. The CLI's own authentication settings determine whether it uses a subscription or API credentials. Usage limits still apply.

`GET /api/health` reports provider readiness without generating model output. Claude and Codex have offline login checks. Gemini installation can be checked, but its login remains unverified until a call succeeds.

`pnpm setup:check` checks Node, the database, extensions, migrations and the selected CLI login without generating model output. If the selected CLI is unavailable, it also checks which other local providers are available.

Useful settings in [.env.example](.env.example):

- `LLM_CLI_CONCURRENCY=1` and `LLM_CLI_TIMEOUT_MS=180000` bound local calls.
- `CLAUDE_CLI_BIN`, `CODEX_CLI_BIN`, `GEMINI_CLI_BIN` select executable paths.
- `CODEX_CLI_MODEL` and `GEMINI_CLI_MODEL` optionally select models.
- `DATABASE_URL`, `HOST`, `PORT`, `APP_BASE_URL` configure local services.
- `GITHUB_TOKEN` and `GITHUB_REPO` enable remote PRs; unset uses a local git mirror.
- Google OAuth credentials enable live Search Console. Tokens are encrypted at rest.

During import or under **Runs & reliability → Costs**, set an optional daily model request limit for this website. Zero pauses requests. The counter resets at 00:00 UTC. A failed attempt, fallback or repair uses a slot. CLI or SDK retries outside the app may add usage.

Before a refresh, visibility check or judge run, **Recheck usage** reads the current count without using a request. A new visibility check needs one request per question, engine and sample, plus one if it generates the questions. A retry can start with one request left. Completed answers are retained. A refresh or evaluation may also stop partway through. Checking the count reserves nothing. The server rechecks the limit before starting work and before each request, even when the preview is unavailable.

In **Runs & reliability → Costs**, expand **Estimate API cost with your rates**. Choose all recorded website activity or a single refresh. Enter a USD rate per million tokens for each nonzero row, including cache reads and writes. Enter zero explicitly if a category is free. The calculator multiplies each separate count by its rate, divides by one million and adds the results. It applies one set of rates across the selection, flags mixed models and missing token counts, and clears when you leave the view. This local estimate cannot establish a provider charge or subscription balance.

In **Brand & rules → Fact store**, check a quote against the saved source before retiring or restoring a fact. Both actions require a reason. Each subsequent model step excludes retired entries from the fact store, including in a refresh already underway. A waiting edit citing a retired fact is blocked at approval and delivery. Profile wording and published pages stay unchanged.

Cost displays record reported or estimated API-equivalent usage. They do not show your remaining subscription allowance or a subscription bill. Automatic weekly refreshes remain off until enabled.

CLI calls run in temporary working directories with tool use disabled. Codex and Gemini can still load global instructions from their login's home directory; use a dedicated worker OS account when neutral visibility measurements matter. The app does not copy or change CLI credentials. Claude/Gemini response budgets are passed through; Codex uses its timeout and bounded output capture because its CLI has no equivalent supported output-token setting.

## Verification

```sh
pnpm typecheck
pnpm test
pnpm audit:edits
pnpm build
pnpm --filter @maintouch/web exec playwright install chromium
pnpm e2e:generalized
pnpm e2e:journey
```

The API tests use real PostgreSQL with disposable workspaces and isolated job schemas. They use mocked model responses. Set `DATABASE_URL` to a migrated local database before running them.

`pnpm audit:edits` replays 43 stored proposals and the diagnostic cases without calling a model. See [evidence checks](docs/evidence-checks.md) for the three stages and limitations.

`pnpm pilot:paired` builds `.data/reviews/editorial-pilot/paired-review.html`. A reviewer decides on two fictional articles, locks those decisions and reviews them again with the inbox evidence tools. Use `pnpm pilot:results path/to/editorial-comparison.json` to check a returned file. The [editorial pilot](docs/editorial-pilot.md) also offers the original single-pass review via `pnpm pilot:review`. These commands run locally without model requests.

`pnpm e2e:generalized` starts its own web server and uses network fixtures; it needs no database, original seed or model credentials. The CI workflow runs it alongside typechecking, the build and database tests against an empty PostgreSQL instance.

See [Local backup and recovery](docs/local-recovery.md) before migrating an existing installation. `pnpm e2e:recovery` adds a restore rehearsal to the sample journey. It needs the PostgreSQL command-line tools.

`pnpm e2e:journey` builds the app and starts the API, worker, browser and Git mirror against a new temporary database. The local PostgreSQL role needs permission to create a database and the required extensions. The test uses fixture HTML and mock models. It checks the standalone sample with the browser offline, then tests source selection, review and export in two tabs, local save and rollback. Screenshots go to `.data/e2e/journey/`.

**Upgrading an existing install** — Back up the installation and run `pnpm db:migrate` against the intended database before starting the new code. Migrations `0011` through `0014` add sign-off history, review versions, website archiving and failed-scan status. Upgrade the API and workers together. Reopen old review tabs. Migration `0010` adds a version to each Search Console connection. Sync any connected Search Console property once to establish its first complete snapshot. Old live rows are retained but excluded until that sync.

`pnpm e2e` exercises the historical seeded workspace through a disposable clone and verifies the seed is unchanged. It requires running API and web servers plus the original dataset. See [verification notes](docs/generalization.md) for this implementation's checks and limits.

## Scope and evidence

This is a local, single-operator application with multiple website workspaces. It does not provide hosted account authentication or shared-team access controls. The crawler reads server-rendered HTML; JavaScript-only content and unusual URL taxonomies may need further support. Sitemap fallback and page caps do not guarantee exhaustive site coverage.

Historical eval rounds and the Maintouch findings are example evidence, not results for a newly added website. Synthetic Search Console replay remains explicitly labelled. Workspace-specific runs and regression cases are shown separately from the shared example benchmark.

- [Maintouch case study](docs/maintouch-case-study.md)
- [Original page-level findings](docs/findings/README.md)
- [Evaluation report](evals/report.md)
- [API contract](docs/m2-api.md)
- [One-page trial and measured token usage](docs/one-page-trial.md)
- [Two-article pilot, measured usage through judging and editorial findings](docs/editorial-pilot.md)
- [Local checks and remaining trial requirements](docs/verification-2026-12-13.md)
- [Generalization changes and verification](docs/generalization.md)
