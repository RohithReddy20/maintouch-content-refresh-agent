# M2 API contract (for the M3 Svelte 5 UI)

Hono REST and SSE API. Source: `apps/api/src/server.ts` and `apps/api/src/routes/*`. Every route is under `/api`.

## Run it

```sh
pnpm --filter @maintouch/api run dev     # http://localhost:3001 (PORT to change)
```

- **Database:** `DATABASE_URL`, default `postgresql://rohith@127.0.0.1:5432/maintouch`.
- **pg-boss:** schema `PGBOSS_SCHEMA`, default `pgboss`.
- **CORS:** `http://localhost:5173` and `http://127.0.0.1:5173`.
- **Engine switches:**
  - `ENGINE_DISABLED=true` serves the API with no engine, so mutations that need the worker return 503 `worker_unavailable`.
  - `WORKER_ENABLED=false` starts the engine but runs no workers.
- **GitHub publishing:** set `GITHUB_TOKEN` and `GITHUB_REPO` for REST mode. Otherwise publishing writes to a real local git
  mirror at `.data/content-mirror/<workspaceId>`.
- **GSC OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI` (default
  `http://localhost:3001/api/gsc/oauth/callback`). `APP_BASE_URL` is where the callback page links back to.
- **Secrets at rest:** `MAINTOUCH_ENCRYPTION_KEY`. If unset, a 0600 key file is created under `.data/secrets/`.

**Errors** always have the shape `{ "error": { "code", "message", "details"? } }`. Validation failures return 400 and list
the Zod issues in `details`.

## Reads

| Route | Notes |
|---|---|
| `GET /health` | DB, pg-boss engine and worker state |
| `GET /workspaces`, `GET /workspaces/:ws` | Settings, GSC mode, CMS adapter, schedule, `archivedAt` and `activityVersion`. Archived sites remain listed. |
| `GET /workspaces/:ws/pages[?type&q&limit&offset]`, `GET /workspaces/:ws/pages/:pageId` | Crawled pages |
| `GET /workspaces/:ws/priorities` | Ranked candidates with reasons. `gscMode` + label: "Fixture Replay" or "Live GSC OAuth" |
| `GET /workspaces/:ws/runs[?state&trigger]` | `approvalEligible` is a number on `awaiting_approval` runs, else null |
| `GET /runs/:runId` | Hunks with `reviewVersion` and optional `exception`, claims with saved source context and scan status, judge verdicts, invariant results and approval eligibility |
| `GET /runs/:runId` for draft inputs | `draft.inputs` contains the supplied fact count, search source and comparison status, striking query count, matched prompt count and successful answer sample count. Older or malformed step records return null. It contains no query text. |
| `GET /runs/:runId` after a no-edit assessment | `newSearchComparison` is null unless a newer, current live sync supplies a usable comparison missing from the latest unchanged assessment. `prior` and `recent` include inclusive UTC dates `from` and `through`, clicks and impressions. Prior totals are scaled to four weeks. Reading this field does not override the cooldown or enqueue a run. |
| `GET /runs/:runId/steps`, `GET /runs/:runId/publications`, `GET /runs/:runId/preview[?adapter]` | Step history, delivery records and a preview of approved wording. The preview includes `unfinished` edits, their exact wording and a `previewToken` bound to the selection and destination. |
| `GET /runs/:runId` for an edit export | Claim records include `sourceCrawledAt` for an exact URL match in the same website. It identifies the last saved crawl. The verification may have happened earlier. The browser re-reads the run before saving the selected edit as plain text. |
| `GET /runs/:runId/source-check` | Read-only comparison with the configured GitHub Markdown file. Returns `matched`, `different` or `missing` with branch, commit, path and check time. An error is an unconfirmed result. |
| `GET /workspaces/:ws/brand`, `.../brand/versions`, `.../brand/facts`, `.../brand/locked`, `.../brand/banned-claims` | Active profile and its version history. The facts view accepts `state=active` or `state=retired` and reports quote match, source hash and crawl date. |
| `GET /workspaces/:ws/rules` | Proposed rules created by rejections (`pending`, `accepted`, `dismissed`) |
| `GET /workspaces/:ws/aeo` | AEO probe summary: filtered `topCompetitors` and `excludedNonCompetitors` |
| `GET /workspaces/:ws/costs` | Model usage by purpose, page and prompt version. `callLimit` reports the website limit, reserved requests and current UTC day independently of ledger date filters. |
| `GET /workspaces/:ws/cooldowns`, `.../schedule`, `.../reliability`, `.../cms/health` | Ops |
| `GET /workspaces/:ws/health`, `GET /workspaces/:ws/alerts` | Health report and alerts (below) |
| `GET /workspaces/:ws/gsc/status` | Connection, mode, `connectionVersion`, last sync, errors and `needsReconnect`. `rowsBySource` excludes inactive imports. `retainedLiveRows` counts older live rows outside the accepted snapshot. |
| `GET /workspaces/:ws/evals/{golden,negative-controls,cases,runs,runs/:suiteRunId}`, `GET /evals/rounds` | Evals |
| `GET /webhook-receiver/deliveries?workspaceId=`, `GET /webhook-receiver/documents?workspaceId=` | Loopback webhook CMS |

## Mutations

| Route | Body | Result |
|---|---|---|
| `POST /workspaces/:ws/activity` | `{archived, version, confirmed: true}` | Use the current `activityVersion`. Returns `{workspace, schedulePending}`. Busy sites and stale requests return 409. Archive retains data. Archive and restore both turn off weekly refreshes and daily Search Console syncs. |
| `PATCH /workspaces/:ws/settings` | `{name?, sitemapUrl?, github?, cooldownDays?, diffBudget?, cmsAdapter?: "github_pr"\|"webhook", webhookUrl?, scheduleEnabled?, scheduleCron?, scheduleMaxRuns?, gscMode?, gscAutoSync?}` | Updated workspace. Scheduling is opt-in. |
| `POST /workspaces/:ws/costs/limit` | `{limit, expected}` | Both values are nonnegative integers or `null` for unlimited. Zero pauses model requests. An outdated expected value returns 409. Exhausted model actions return 429 before enqueue where possible. Workers reserve each request separately. |
| `POST /workspaces/:ws/brand/facts` | `{profileId, factId, sourceHash, retired, reason}` | Creates a profile version. Stale decisions, unmatched restores and changes during publication return 409. The server rechecks retired citations before each subsequent model step, approval and delivery. |
| `POST /workspaces/:ws/crawl` | `{urls?: string[]}` (on-site only) | 202 with `{jobId}` |
| `POST /workspaces/:ws/refresh` | `{pageId?, overrideCooldown?, limit?}` | 202 with run ids. 422 `guard_violation` for a locked page or cooldown. 409 if a run is already active. |
| `POST /runs/:runId/hunks/:hunkId/review` | `{action: "approve"\|"edit"\|"reject", reviewVersion, editedText?, reason?, note?, confirmation?}` | Approval and edits require a current saved page. A rejection creates a `proposed_rules` row and an `eval_cases` regression entry. |
| `POST /runs/:runId/bulk-approve` | `{hunkIds?, override?}` | `{approved[], refused[{hunkId, reasons}], overridden: []}`. A true `override` returns 400. |
| `POST /runs/:runId/reject` | `{reason, note?, versions}` | Send an object mapping each edit ID to its review version. A stale version returns 409 and creates no rule. |
| `POST /runs/:runId/close-stale` | `{expectedPageHash, confirmed: true}` | Moves a stale run to Rejected without proposing a rule or creating an evaluation case. Returns 409 if the saved page changed again or the draft is still current. |
| `POST /runs/:runId/publish` | `{adapterType?, previewToken?, resolvedBranch?, leaveOutUnfinished?}` | An unfinished review requires the current preview token and `leaveOutUnfinished: true`. Return the resolved branch when present. Changed or unconfirmed selections return 409. Success returns 202 `{runId, jobId, idempotencyKey, state, alreadyPublished}`. A repeat request returns 200 with `alreadyPublished: true`. |
| `POST /runs/:runId/rollback` | `{publicationId?}` | Real `git revert` or webhook rollback, plus a `page_versions` restore |
| `POST /rules/:ruleId/accept`, `POST /rules/:ruleId/dismiss` | none | Accept creates a new active `brand_profiles` version |
| `POST /workspaces/:ws/gsc/mode` | `{mode: "fixture_replay"\|"live_oauth"}` | GSC status |
| `POST /workspaces/:ws/gsc/disconnect` | `{connectionVersion, confirmed: true}` | Clears that website’s saved tokens, property and active search snapshot. Returns `{status, schedulePending}`. A stale confirmation returns 409. No Google-side revocation occurs. |
| `GET /workspaces/:ws/gsc/oauth/authorize[?redirect=1]` | none | `{url}`, or a 302 to Google |
| `GET /gsc/oauth/callback` | none | HTML page. Stores encrypted tokens and picks the property, then links back to the SPA at `#/aeo?ws=<id>&gsc=connected\|no_property\|error`. |
| `POST /workspaces/:ws/gsc/sync` | none | 202. Live Search Analytics sync. |
| `POST /workspaces/:ws/evals/run` | `{suites?: ("invariants"\|"negative_controls"\|"regressions"\|"golden"\|"judge")[], runIds?, judge?}` | Suite run with results. `judge` spends real LLM tokens. |
| `POST /webhook-receiver` | Signed body | Verifies `X-Maintouch-Signature` (`sha256=` + hex HMAC-SHA256 of `timestamp.body`), `X-Maintouch-Timestamp` and `X-Maintouch-Idempotency-Key` |

**Rejection reasons:** `factual_error`, `off_brand_voice`, `wrong_intent`, `unverified_claim`, `locked_cta_touched`,
`too_aggressive`, `cannibalization_risk`.

## Reviewing a draft

Use `GET /runs/:runId` before acting. Include the edit’s current `reviewVersion` with an edit, approval or rejection. Omitted versions default to zero. After a 409, fetch the latest review and compare the wording before resubmitting. Saving an edit and approving the exact saved `editedText` are two separate requests.

Bulk approval applies to pending edits that pass the current invariant checks, have no unresolved claims, and have an explicit judge acceptance. Stale pages, failed target scans and retired facts also block eligibility. Review refused edits individually.

When `exception.required` is true, approval requires `confirmation: {fingerprint, reason}`. Use the server’s current fingerprint and a trimmed reason of 1–500 characters. The server binds the decision to this site, run, edit, wording and evidence. Changed evidence can invalidate a previous receipt. Inspect `exception.receipt.current` before delivery. Acknowledgment does not change any evidence verdict or bypass a failed target scan. Keep the private reason out of outbound files and delivery payloads.

A failed scan retains the last good page. `page.latestFetchFailure` describes the failed target, and `sourceFailure` describes an affected claim source. The inbox refreshes on both failed and successful crawl events. Request a targeted crawl to check again. A new page hash makes the old draft stale.

## Health and alerts

`GET /workspaces/:ws/health` returns `{status: ok|degraded|critical, alerts[], errors[]}`. Each alert has a stable `id`, a
`severity` and a `kind`. The kinds:

| Kind | What it reports |
|---|---|
| `gsc_token_missing`, `gsc_token_expired`, `gsc_sync_stale` | Live mode only |
| `crawl_stale` | No crawl in more than 7 days |
| `runs_failed` | Scheduled failures are critical; manual failures are warnings |
| `jobs_dead_lettered` | Jobs in the dead-letter queue |
| `offer_copy_contradiction` | One site-level finding: 40/97 blog posts against `/pricing`, with per-class evidence. Offer copy stays locked (policy a). |
| `cannibalization_cluster` | 10 on the seeded data. Each has URLs, the suggested primary page and the shared queries. |
| `gsc_fixture_mode` | Info |

## SSE

`GET /workspaces/:ws/events` (`text/event-stream`). Events are not persisted, so there is no `Last-Event-ID` replay: refetch REST state on reconnect.

- **Framing:** `event:` is the envelope type, `id:` the envelope id, and `data:` the JSON envelope
  `{type, workspaceId, id, at, ...}`. A heartbeat comment is sent periodically, and the stream sets `retry: 3000`.
- **Types:** `run.created`, `run.state`, `run.step`, `hunk.reviewed`, `publication`, `rollback`, `rule.proposed`,
  `rule.decided`, `crawl`, `job`, `health`.
- **Payloads** carry ids and states only. Refetch the details over REST.
