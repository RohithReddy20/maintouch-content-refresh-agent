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
| `GET /workspaces`, `GET /workspaces/:ws` | Settings, GSC mode, CMS adapter, schedule |
| `GET /workspaces/:ws/pages[?type&q&limit&offset]`, `GET /workspaces/:ws/pages/:pageId` | Crawled pages |
| `GET /workspaces/:ws/priorities` | Ranked candidates with reasons. `gscMode` + label: "Fixture Replay" or "Live GSC OAuth" |
| `GET /workspaces/:ws/runs[?state&trigger]` | `approvalEligible` is a number on `awaiting_approval` runs, else null |
| `GET /runs/:runId` | Hunks, diffs, claims and verifications, judge verdicts, invariant results, `approval` block with per-hunk `{eligible, reasons}` |
| `GET /runs/:runId/steps`, `GET /runs/:runId/publications`, `GET /runs/:runId/preview[?adapter]` | Step history; publications; what would ship (approved and edited hunks only) |
| `GET /workspaces/:ws/brand`, `.../brand/versions`, `.../brand/facts`, `.../brand/locked`, `.../brand/banned-claims` | Active profile and its version history |
| `GET /workspaces/:ws/rules` | Proposed rules created by rejections (`pending`, `accepted`, `dismissed`) |
| `GET /workspaces/:ws/aeo` | AEO probe summary: filtered `topCompetitors` and `excludedNonCompetitors` |
| `GET /workspaces/:ws/costs` | LLM cost by purpose, page and prompt version |
| `GET /workspaces/:ws/cooldowns`, `.../schedule`, `.../reliability`, `.../cms/health` | Ops |
| `GET /workspaces/:ws/health`, `GET /workspaces/:ws/alerts` | Health report and alerts (below) |
| `GET /workspaces/:ws/gsc/status` | Connection, mode, last sync and error, `needsReconnect` |
| `GET /workspaces/:ws/evals/{golden,negative-controls,cases,runs,runs/:suiteRunId}`, `GET /evals/rounds` | Evals |
| `GET /webhook-receiver/deliveries?workspaceId=`, `GET /webhook-receiver/documents?workspaceId=` | Loopback webhook CMS |

## Mutations

| Route | Body | Result |
|---|---|---|
| `PATCH /workspaces/:ws/settings` | `{cooldownDays?, diffBudget?, cmsAdapter?: "github_pr"\|"webhook", webhookUrl?, scheduleEnabled?, scheduleCron?, scheduleMaxRuns?, gscMode?}` | Updated workspace. Scheduling is opt-in. |
| `POST /workspaces/:ws/crawl` | `{urls?: string[]}` (on-site only) | 202 with `{jobId}` |
| `POST /workspaces/:ws/refresh` | `{pageId?, overrideCooldown?, limit?}` | 202 with run ids. 422 `guard_violation` for a locked page or cooldown. 409 if a run is already active. |
| `POST /runs/:runId/hunks/:hunkId/review` | `{action: "approve"\|"edit"\|"reject", editedText?, reason?, note?}` | Hunk. A reject creates a `proposed_rules` row and an `eval_cases` regression entry. |
| `POST /runs/:runId/bulk-approve` | `{hunkIds?, override?}` | `{approved[], refused[{hunkId, reasons}], overridden[]}` |
| `POST /runs/:runId/reject` | `{reason, note?}` | Rejects the whole run |
| `POST /runs/:runId/publish` | `{adapterType?}` | 202 `{runId, jobId, idempotencyKey, state, alreadyPublished}`. A repeat request returns 200 with `alreadyPublished: true`. |
| `POST /runs/:runId/rollback` | `{publicationId?}` | Real `git revert` or webhook rollback, plus a `page_versions` restore |
| `POST /rules/:ruleId/accept`, `POST /rules/:ruleId/dismiss` | none | Accept creates a new active `brand_profiles` version |
| `POST /workspaces/:ws/gsc/mode` | `{mode: "fixture_replay"\|"live_oauth"}` | GSC status |
| `GET /workspaces/:ws/gsc/oauth/authorize[?redirect=1]` | none | `{url}`, or a 302 to Google |
| `GET /gsc/oauth/callback` | none | HTML page. Stores encrypted tokens and picks the property, then links back to the SPA at `#/aeo?ws=<id>&gsc=connected\|no_property\|error`. |
| `POST /workspaces/:ws/gsc/sync` | none | 202. Live Search Analytics sync. |
| `POST /workspaces/:ws/evals/run` | `{suites?: ("invariants"\|"negative_controls"\|"regressions"\|"golden"\|"judge")[], runIds?, judge?}` | Suite run with results. `judge` spends real LLM tokens. |
| `POST /webhook-receiver` | Signed body | Verifies `X-Maintouch-Signature` (`sha256=` + hex HMAC-SHA256 of `timestamp.body`), `X-Maintouch-Timestamp` and `X-Maintouch-Idempotency-Key` |

**Rejection reasons:** `factual_error`, `off_brand_voice`, `wrong_intent`, `unverified_claim`, `locked_cta_touched`,
`too_aggressive`, `cannibalization_risk`.

## Approval gate (stricter in M2)

A hunk is clean-approvable only when all three hold:

1. All 6 invariants pass on a live re-check of what would ship.
2. It has 0 ungrounded claims.
3. A judge verdict exists and is not `reject`.

The run-detail badge and `bulk-approve` use the same function, `runApprovalEligibility`, so they cannot disagree.
`override: true` approves refused hunks anyway and lists them in `overridden`.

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
