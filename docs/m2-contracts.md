# M2 Module Contracts (internal, for parallel implementers)

Authoritative product rules: `docs/product-spec.md` (§2.2, §2.3, §2.4, §2.6, §2.7). M1 contracts: `docs/m1-contracts.md`.
M1 eval findings that M2 must honour: `evals/report.md` (§9 decisions below).

**Locked, do not edit** (report needed changes in your final message instead):
`apps/api/src/db/schema.ts` + `apps/api/drizzle/*` (migration `0002_m2_workflow_cms_feedback.sql` is already applied),
`packages/shared/src/schemas.ts`, `apps/api/src/llm/types.ts`, `apps/api/src/lib/crypto.ts`, `apps/api/src/events/bus.ts`,
`apps/api/src/refresh/context.ts`, `apps/api/package.json`, root `package.json`.

Conventions: ESM TS, relative imports end in `.js`, strict + `noUncheckedIndexedAccess`, no `any`. Tests: vitest `*.test.ts`
next to sources. DB: `postgresql://rohith@127.0.0.1:5432/maintouch` (TCP). Never shell out with string interpolation —
use `execFile` with arg arrays.

## Non-negotiables

1. **The seeded `maintouch.com` workspace is demo data. Tests must NEVER read-modify it.** Every DB test creates its own
   throwaway workspace (`seedFixture` in `src/refresh/test-fixtures.ts`, or your own) and deletes it in `afterAll`
   (`cleanupFixture`). Never delete/update rows by anything but your test workspace id. Do not re-run AEO probes, crawls
   or refreshes against the seeded workspace.
2. **pg-boss in tests uses an isolated schema** `pgboss_test_<random>` and drops it (`DROP SCHEMA ... CASCADE`) after.
   The dev server uses schema `PGBOSS_SCHEMA ?? "pgboss"`.
3. Tests use `MockProvider` only (no real LLM spend). External HTTP services (GitHub API, Google OAuth/GSC) are
   exercised in tests against a **local in-process HTTP server** that implements the real wire protocol, with base
   URLs injected via options/env. Production code paths must be the real ones (no `if (test)` branches).
4. No in-memory workflow state: everything that must survive a restart lives in Postgres (run state, publications,
   rules) or pg-boss tables.
5. Events: every state change emits via `emitEvent(executor, event)` from `src/events/bus.ts`, using the **same
   executor/transaction** as the change (delivered on commit). Event types are defined there — use them as-is.
6. Pricing/offer copy stays locked (Observer decision 1). Gate policy (decision 2): clean/bulk approval requires
   0 judge `reject` verdicts, 0 `ungrounded` claims and all 6 invariants passing for each hunk.

## Shared foundations already in place (owner: lead)

- Schema additions (see `schema.ts`): `workspaces.{cmsAdapter, webhookUrl, webhookSecretEnc, scheduleEnabled,
  scheduleCron, scheduleMaxRuns, gscAccessTokenEnc, gscPropertyUrl, gscLastSyncAt, gscLastError}`,
  `refresh_runs.{cooldownOverride, publishAdapter, reviewNote, reviewedAt}`, `brand_profiles.{factsProfileId, changeNote}`,
  `proposed_rules.{sourceRunId, rulePayload, reviewerNote, appliedProfileId, evalCaseId}`,
  `cms_publications.{rollbackRef, diff}`, `page_versions.{cmsPublicationId}` + source `"pre_publish"`,
  new tables `webhook_deliveries`, `eval_suite_runs`. `CMS_ADAPTER_TYPES` / `CmsAdapterType` exported from schema.ts.
- `src/lib/crypto.ts`: `encryptSecret`, `decryptSecret`, `randomSecret`, `DATA_DIR` (repo `.data/`, override `MAINTOUCH_DATA_DIR`).
- `src/events/bus.ts`: `emitEvent`, `MaintouchEvent`, `EventEnvelope`, `EventSubscriber`, `getEventSubscriber`, `closeEventSubscriber`.
- `src/refresh/context.ts`: `factsProfileIdOf(profile)` — facts for a profile version live under
  `factsProfileId ?? id`. Any code that loads brand_facts for a profile MUST use it.

## Ownership map

| Agent | Owns (create/edit only these) |
|---|---|
| A — workflow | `src/worker/**`, `src/refresh/state-machine.ts`, `src/refresh/pipeline.ts` (+ their tests) |
| B — cms/publish | `src/cms/**`, `src/publish/**` |
| C — gsc/health | `src/gsc/oauth.ts`, `src/gsc/client.ts`, `src/gsc/sync.ts`, `src/gsc/status.ts`, `src/health/**` (+ tests) |
| D — feedback/evals | `src/feedback/**`, `src/evals/runner.ts`, `src/evals/rounds.ts`, `src/refresh/judge.ts` (gate only) (+ tests) |
| E — api | `src/server.ts`, `src/main.ts`, `src/routes/**`, `src/api/**`, `src/scripts/m2-smoke.ts`, `src/scripts/m2-verify.ts` |
| lead | everything else (llm/cli.ts, aeo/stability.ts, refresh/prompts.ts, shared/, schema, docs, evals/) |

## A — Workflow engine (`src/worker/`)

```ts
// src/worker/queues.ts
export const QUEUES = {
  advance: "refresh-advance",     // data { runId }            — executes ONE step for the run's persisted state
  crawl: "workspace-crawl",       // data { workspaceId, urls?: string[] }
  weekly: "workspace-weekly",     // data { workspaceId }      — cron tick (pg-boss schedule, key = workspaceId)
  resume: "maintenance-resume",   // data {}                   — resume sweep (on start + every 10 min)
  gscSync: "gsc-sync",            // data { workspaceId }      — handler = C's syncLiveGsc
  dead: "refresh-dead",           // dead-letter queue for advance/crawl jobs
} as const;

// src/worker/engine.ts
export interface EngineOptions {
  db: Db; llm: LlmProvider;
  connectionString?: string;      // default DATABASE_URL
  schema?: string;                // pg-boss schema, default PGBOSS_SCHEMA ?? "pgboss"
  pipelineDeps?: PipelineDeps;    // recrawl, clock, log, stepOptions
  runWorkers?: boolean;           // default true (false = API-only process that can still enqueue)
  publishRun?: typeof publishRun; // injected from B (default import)
  gscSync?: (db: Db, workspaceId: string) => Promise<unknown>; // injected from C
}
export class WorkflowEngine {
  constructor(opts: EngineOptions);
  start(): Promise<void>;          // boss.start, createQueue(s), work handlers, syncSchedules(), resumeSweep()
  stop(opts?: { graceful?: boolean }): Promise<void>;
  enqueueAdvance(runId: string): Promise<string | null>;          // singletonKey = runId (no duplicate advance jobs)
  createManualRun(input: { workspaceId: string; pageId: string; overrideCooldown?: boolean; trigger?: "manual" | "schedule" }):
    Promise<{ runId: string; jobId: string | null }>;              // createRefreshRun (run lock) + priority breakdown for that page + enqueue
  requestPublish(runId: string, opts?: { adapterType?: CmsAdapterType }):
    Promise<{ runId: string; jobId: string | null; idempotencyKey: string | null; state: RunState; alreadyPublished: boolean }>;
    // checks B.publishPreconditions; awaiting_approval → publishing (sets publishAdapter) atomically; enqueue advance.
    // If the run is already publishing/published: no new transition, no double publish; returns current state.
  enqueueCrawl(workspaceId: string, opts?: { urls?: string[] }): Promise<string | null>;
  runWeeklyTick(workspaceId: string, now?: Date): Promise<WeeklyTickResult>; // also the job handler
  syncSchedules(): Promise<void>;  // schedule/unschedule QUEUES.weekly per workspace from workspaces.schedule_enabled/cron
  resumeSweep(): Promise<{ enqueued: string[] }>;  // findResumableRuns → enqueueAdvance
  status(workspaceId?: string): Promise<EngineStatus>; // queues (queued/active/failed counts), schedules, dead-letter jobs, worker running
}
export interface WeeklyTickResult { workspaceId: string; at: string; candidates: number; started: { runId: string; pageId: string; url: string }[];
  skipped: { pageId: string; url: string; reasons: string[] }[] }
```

Behaviour:
- One pg-boss job = one step. The advance handler loads `refresh_runs.state`, runs `REFRESH_STEPS[resumableNextStep(state)]`,
  then enqueues the next advance job unless the run is resting (`awaiting_approval` / terminal). Zero in-memory state.
- `awaiting_approval` holds nothing: no job, no timer. `requestPublish` is the only way forward.
- Retries: `runStep` already retries a step in-process (exponential backoff). Retryable infrastructure errors that escape
  (e.g. DB down) are retried by pg-boss (`retryLimit` 3, `retryBackoff` true) and dead-lettered to `QUEUES.dead`.
  `NonRetryableError` → the run is already `failed` by `runStep`; complete the job, do not retry.
- Crash-safe resume: `start()` calls `resumeSweep()`; stale `running` run_steps rows are already marked abandoned by `runStep`.
- `prioritizeStep`: honour `run.cooldownOverride` (skip only the cooldown guard; record `cooldownOverridden: true` in the step output).
- `publishStep` (new, in `REFRESH_STEPS`): `runStep(db, runId, "publishing", () => publishRun(db, runId, { adapterType: run.publishAdapter ?? workspace.cmsAdapter }))`.
  `publishRun` (B) performs `publishing → published` itself, inside its own transaction.
- Events: `transition()` emits `run.state`; `createRefreshRun()` emits `run.created`; `runStep()` emits `run.step`
  (running / succeeded / failed). Job failures emit `job`.
- Weekly tick: `prioritizeCandidates` (latest AEO batch, existing guards) → start up to `scheduleMaxRuns` runs with
  `trigger: "schedule"`; pages in cooldown/locked/run-locked are skipped with reasons. Schedules are opt-in
  (`schedule_enabled` default false — scheduled runs spend real LLM budget).

## B — CMS adapters + publish service (`src/cms/`, `src/publish/`)

```ts
// src/cms/types.ts
export interface CmsPage { pageId: string; url: string; path: string; title: string; h1: string }
export interface PublishRequest { workspaceId: string; runId: string; idempotencyKey: string; revisionHash: string; page: CmsPage;
  before: string; after: string; diff: string; hunks: RefreshHunk[]; summary: string }
export interface PreviewResult { adapterType: CmsAdapterType; mode: string; target: string; diff: string; after: string }
export interface PublishResult { adapterType: CmsAdapterType; mode: string; externalRef: string; details: Record<string, unknown> }
  // github local: externalRef = merge/commit SHA; details { branch, commitSha, mergeSha, repoPath, files }
  // github remote: externalRef = PR html_url; details { branch, commitSha, prNumber }
  // webhook: externalRef = receiver acknowledgement id; details { deliveryId, url, attempts }
export interface RollbackRequest { workspaceId: string; runId: string; idempotencyKey: string; page: CmsPage;
  publication: { id: string; externalRef: string | null; payload: unknown }; before: string; after: string }
export interface RollbackResult { rollbackRef: string; details: Record<string, unknown> }
export interface CmsHealth { adapterType: CmsAdapterType; mode: string; ok: boolean; details: Record<string, unknown>; error?: string }
export interface CmsAdapter {
  readonly type: CmsAdapterType; readonly mode: string;
  preview(req: PublishRequest): Promise<PreviewResult>;
  publish(req: PublishRequest): Promise<PublishResult>;   // MUST be idempotent per idempotencyKey (re-call after crash = same result, no duplicate)
  rollback(req: RollbackRequest): Promise<RollbackResult>; // idempotent too
  healthCheck(): Promise<CmsHealth>;
}
// src/cms/index.ts
export function createCmsAdapter(db: Db, workspace: WorkspaceRow, type: CmsAdapterType, opts?: CmsAdapterOptions): CmsAdapter;
```

- `GitHubPrAdapter`: **remote mode** when `GITHUB_TOKEN` + `GITHUB_REPO` (`owner/name`) are set: GitHub REST v3 via `fetch`
  (`GITHUB_API_URL` override for tests): read base branch ref → create blob/tree/commit (or contents API) on branch
  `refresh/<slug>-<shortRunId>` → open PR (body = summary + diff) → rollback opens a revert PR (new branch from base with
  the pre-publish file content). **Local mirror mode** (default): `.data/content-mirror/<workspaceId>/` holding a bare
  `origin.git` and a working `checkout/`. On first use, seed `main` with one Markdown file per crawled page
  (`content/<path>.md`, front-matter url/title) from the `pages` table and push. Publish: branch
  `refresh/<slug>-<shortRunId>` from main, write `after`, commit (message includes run id + idempotency key), merge
  into main with `--no-ff` (the "merged PR" = live), push. Return real SHAs + `git diff` output. Rollback: real
  `git revert -m 1 <mergeSha>` on main + push. Re-publish with the same key → detect the existing commit (key in commit
  message, `git log --grep`) and return it. Run git with `execFile("git", [...], { env: GIT_AUTHOR/COMMITTER = "Maintouch Agent <agent@maintouch.local>" })`.
- `WebhookCmsAdapter`: POST JSON `{ event: "publish"|"rollback", idempotencyKey, workspaceId, runId, page, markdown, diff, revisionHash, sentAt }`
  to `workspace.webhookUrl ?? ${API_BASE_URL ?? "http://127.0.0.1:" + (PORT ?? 3001)}/api/webhook-receiver`. Headers:
  `X-Maintouch-Event`, `X-Maintouch-Idempotency-Key`, `X-Maintouch-Timestamp` (unix seconds),
  `X-Maintouch-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<rawBody>")>`. Secret = `decryptSecret(workspace.webhookSecretEnc)`,
  generated + stored (encrypted) on first use. Retries on network errors and 5xx (3 attempts, exponential backoff, no retry on 4xx).
  Every attempt → `webhook_deliveries` row (direction `outbound`).
- Loopback receiver (pure handler; E mounts the routes):
  `handleWebhookDelivery(db, { headers: Record<string,string|undefined>, rawBody: string, url: string }): Promise<{ status: number; body: unknown }>`
  — verifies timestamp (±300 s) and signature (timing-safe) against the workspace secret (workspaceId from body),
  dedupes on idempotency key + event (duplicate → 200 `{ ok: true, duplicate: true }`, nothing re-applied), logs an
  `inbound` row with `signatureValid`, returns 401 on bad signature. `listWebhookDeliveries(db, { workspaceId?, idempotencyKey?, direction?, limit? })`.
- Publish service (`src/publish/service.ts`):
  ```ts
  export function idempotencyKeyFor(runId: string, revisionHash: string, adapterType: CmsAdapterType): string; // `${runId}:${revisionHash}:${adapterType}`
  export async function effectiveHunks(db, runId): Promise<{ hunks: RefreshHunk[]; hunkIds: string[]; pending: number; rejected: number }>;
    // approved hunks + edited hunks (editedText replaces proposedText), in ordinal order
  export async function publishPreconditions(db, runId): Promise<{ ok: boolean; problems: string[]; revisionHash: string | null; approved: number; pending: number }>;
    // run awaiting_approval (or publishing for resume); >=1 approved/edited; invariants re-checked on the effective set
    // (checkInvariants via invariantContextFor); page.contentHash === run.baseContentHash (no stale snapshot); hunks apply cleanly.
  export async function previewRun(db, runId, adapterType?): Promise<PreviewResult & { revisionHash: string; idempotencyKey: string }>;
  export async function publishRun(db, runId, opts: { adapterType: CmsAdapterType; adapterFactory?: typeof createCmsAdapter }): Promise<PublishOutcome>;
    // requires run.state === "publishing". INSERT cms_publications ... ON CONFLICT (idempotency_key) DO NOTHING.
    // existing row status "published" → do NOT call the adapter again (duplicate: true) and just finish the transition.
    // else adapter.publish → one tx: publication published + externalRef/diff/payload, page_versions pre_publish (n+1)
    // and publish (n+2) snapshots (cmsPublicationId set), pages.lastPublishedAt = now (drives the cooldown),
    // run.revisionHash = published revisionHash, transition publishing → published, emitEvent "publication".
    // pages.markdown/contentHash are NOT changed (they mirror the live crawl of the external site).
  export async function rollbackPublication(db, publicationId: string, opts?): Promise<RollbackOutcome>;
    // idempotent: already rolled_back → return it. adapter.rollback → tx: status rolled_back, rollbackRef, rolledBackAt,
    // page_versions "rollback" snapshot (= the pre_publish markdown), emitEvent "rollback". Run state stays "published".
  export interface PublishOutcome { publicationId: string; idempotencyKey: string; duplicate: boolean; externalRef: string | null; adapterType: CmsAdapterType; diff: string }
  ```
- The DB unique constraint on `cms_publications.idempotency_key` is the last line of defence: concurrent publishers race
  on INSERT; the loser must not call the adapter.

## C — GSC connector + health monitor

```ts
// src/gsc/oauth.ts — real Google OAuth2 (env GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
//   default http://localhost:3001/api/gsc/oauth/callback; endpoint overrides GOOGLE_OAUTH_AUTH_URL, GOOGLE_OAUTH_TOKEN_URL)
export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export function gscOAuthConfigured(): boolean;
export function buildAuthorizeUrl(workspaceId: string, opts?: { now?: Date }): { url: string; state: string };
  // access_type=offline, prompt=consent, include_granted_scopes; state = signed (HMAC) { workspaceId, nonce, exp 10 min }
export async function handleOAuthCallback(db, params: { code: string; state: string }): Promise<{ workspaceId: string; propertyUrl: string | null }>;
  // verify state, exchange code, store encrypted refresh + access token, expiry; pick property via sites.list matching workspace siteUrl
export async function getValidAccessToken(db, workspaceId: string, opts?: { now?: Date }): Promise<string>;
  // refresh when expiring (60 s skew); invalid_grant → gscLastError set, throws GscAuthError (health shows it)
export class GscAuthError extends Error {}
// src/gsc/client.ts — Search Console API v3 (base override GSC_API_BASE)
export async function listSites(accessToken): Promise<{ siteUrl: string; permissionLevel: string }[]>;
export async function querySearchAnalytics(accessToken, property, req: { startDate: string; endDate: string; dimensions: ("page"|"query"|"date")[]; rowLimit?: number; startRow?: number }): Promise<GscApiRow[]>; // paginates (25k rows)
// src/gsc/sync.ts
export async function syncLiveGsc(db, workspaceId: string, opts?: { weeks?: number; now?: Date }): Promise<{ rows: number; pages: number; weeks: number }>;
  // daily page×query rows → weekly rows (source live_oauth) upserted into gsc_metrics for known pages; sets gscLastSyncAt
// src/gsc/status.ts
export async function gscStatus(db, workspaceId): Promise<GscStatus>; // { mode, label: "Fixture Replay" | "Live GSC OAuth", oauthConfigured, connected, propertyUrl, tokenExpiresAt, lastSyncAt, lastError, rowsBySource }
export async function setGscMode(db, workspaceId, mode: "fixture_replay" | "live_oauth"): Promise<GscStatus>; // live_oauth without a token is allowed but raises a critical health alert
// src/health/monitor.ts
export interface HealthAlert { id: string; kind: HealthAlertKind; severity: "critical" | "warning" | "info"; title: string; detail: string;
  evidence: Record<string, unknown>; recommendation: string; detectedAt: string }
export type HealthAlertKind = "gsc_token_missing" | "gsc_token_expired" | "gsc_sync_stale" | "gsc_fixture_mode" | "crawl_stale"
  | "runs_failed" | "jobs_dead_lettered" | "offer_copy_contradiction" | "cannibalization_cluster";
export interface HealthReport { workspaceId: string; status: "ok" | "degraded" | "critical"; checkedAt: string; gsc: GscStatus;
  crawl: { lastCrawlAt: string | null; ageDays: number | null; stale: boolean }; runs: { failedLast7d: number; byState: Record<string, number> };
  alerts: HealthAlert[]; siteFindings: { offerCopy: OfferCopyFinding | null; cannibalizationClusters: CannibalizationCluster[] } }
export async function computeHealth(db, workspaceId, opts?: { now?: Date; deadLetters?: () => Promise<{ queue: string; count: number; lastError?: string }[]> }): Promise<HealthReport>;
// src/health/site-findings.ts (deterministic, no LLM)
export async function findOfferCopyContradictions(db, workspaceId): Promise<OfferCopyFinding | null>;
  // offer claims (free tier/plan, "free for a year", "N prompts free", trials, discounts) across blog pages vs the /pricing page
  // text + pricing brand_facts; e.g. maintouch.com → 47/97 blog posts advertise a free tier that /pricing does not. Include
  // counts, affected URLs, the conflicting phrases, the pricing-page evidence snippet, and the recommendation (decision (a):
  // keep offer copy locked; route one site-level fix to the pricing owner).
export async function findCannibalizationClusters(db, workspaceId): Promise<CannibalizationCluster[]>;
  // from the latest non-superseded runs' drafting output `cannibalization.targetQueryConflicts` (severity "block"),
  // grouped into URL clusters (union-find), plus title/h1 similarity ≥ block threshold across blog pages (shared findCannibalization).
  // maintouch.com M1 → the 6 block-level conflicts listed in evals/report.md §6.
```

## D — Feedback loop + eval runner

```ts
// src/feedback/review.ts
export type ReviewAction = "approve" | "edit" | "reject";
export async function reviewHunk(db, input: { runId: string; hunkId: string; action: ReviewAction; editedText?: string;
  reason?: RejectionReason; note?: string }): Promise<{ hunk: HunkRow; invariantReport?: InvariantReport; rule?: ProposedRuleRow; evalCase?: EvalCaseRow }>;
  // run must be awaiting_approval (else ReviewError 409). edit: re-run deterministic invariants for the edited hunk against
  // the page (invariantContextFor) — failing edit → ReviewError 422 with the report; also flag new numeric tokens not grounded
  // in facts/page (shared claims helpers). reject: reason required → proposed rule + regression eval case in the SAME tx.
export async function bulkApprove(db, runId, opts?: { hunkIds?: string[]; override?: boolean }):
  Promise<{ approved: string[]; refused: { hunkId: string; reasons: string[] }[] }>;
  // refuses hunks with failed invariants, ungrounded claims or a judge "reject" verdict unless override === true
export async function rejectRun(db, runId, input: { reason: RejectionReason; note?: string }): Promise<{ rule: ProposedRuleRow; evalCase: EvalCaseRow }>;
  // pending hunks → rejected; one run-level rule + eval case; transition awaiting_approval → rejected (reviewNote, reviewedAt)
export class ReviewError extends Error { status: 400 | 404 | 409 | 422; details?: unknown }
// src/feedback/rules.ts
export type ProposedRulePayload =
  | { op: "add_banned_claim"; pattern: string }                       // literal phrase or /regex/i, compiled by shared compileBannedClaim
  | { op: "add_locked_section"; path: string; anchor: string; reason: string }
  | { op: "add_locked_page"; path: string }
  | { op: "add_voice_guideline"; text: string }
  | { op: "add_competitor_framing"; text: string };
export function proposeRule(input: { reasonCode: RejectionReason; note?: string; page: { path: string; url: string; h1: string };
  hunk: RefreshHunk; claims: ClaimVerification[]; judgeNote?: string }): { ruleType: string; ruleText: string; rulePayload: ProposedRulePayload };
  // deterministic, concrete, testable (e.g. unverified_claim → ban the exact ungrounded claim phrase; locked_cta_touched →
  // lock that section anchor; cannibalization_risk → voice guideline naming the competing URL/query; off_brand_voice → guideline quoting the note)
export function applyRuleToProfile(profile: BrandProfile, payload: ProposedRulePayload): BrandProfile; // pure, BrandProfileSchema-valid, idempotent
export async function acceptRule(db, ruleId): Promise<{ rule: ProposedRuleRow; profile: { id: string; version: number } }>;
  // tx: new brand_profiles row (version+1, active, factsProfileId = factsProfileIdOf(prev), changeNote), deactivate prev,
  // rule accepted + appliedProfileId + decidedAt; emit rule.decided. Already decided → ReviewError 409.
export async function dismissRule(db, ruleId): Promise<ProposedRuleRow>;
// eval case appended on every rejection: kind "regression", source "rejection", name "<reason> · <path>#<anchor>",
// input { runId, hunkId, pageUrl, anchor, sectionHeading, changeType, originalText, proposedText, claims },
// expectation { verdict: "reject", reasonCode, ruleId, deterministicCheck: InvariantId | null, forbiddenSubstrings: string[] }
// src/evals/runner.ts
export type EvalSuite = "invariants" | "negative_controls" | "regressions" | "golden" | "judge";
export async function runEvalSuite(db, workspaceId, opts: { suites?: EvalSuite[]; runIds?: string[]; llm?: LlmProvider; trigger?: "api" | "schedule" | "test" }): Promise<EvalSuiteResult>;
  // invariants: re-check stored hunks of runIds (default: latest awaiting_approval/published runs) with the CURRENT active profile.
  // negative_controls: runNegativeControls. regressions: each regression eval_case replayed against current deterministic
  // guardrails → "caught_deterministically" | "needs_judge" | "not_caught". golden: m1_golden cases re-checked.
  // judge (only when llm given): re-judge regression cases. Persist to eval_suite_runs; return { id, passed, summary, results }.
// src/evals/rounds.ts
export async function loadRoundComparison(evalsDir?: string): Promise<RoundComparison>; // evals/rounds/round-{1,2}/metrics.json + negative-controls.json
// src/refresh/judge.ts — computeEvalGate: add "0 judge reject verdicts" to the gate (Observer decision 2).
```

## E — Hono API (`src/server.ts`, `src/routes/*`, `src/main.ts`)

`createApp(deps: { db: Db; engine: WorkflowEngine | null; subscriber?: EventSubscriber; evalsDir?: string; llm?: LlmProvider }): Hono`.
CORS `http://localhost:5173` (+ `http://127.0.0.1:5173`). Errors: `{ error: { code, message, details? } }` with 400 (Zod), 404,
409, 422, 500. Zod-validate every body/query/param. Dates ISO strings. `main.ts`: migrate → engine.start() (unless
`WORKER_ENABLED=false`) → serve on `PORT ?? 3001` → graceful SIGINT/SIGTERM shutdown. Script `dev` = `tsx src/main.ts`.

Routes (all under `/api`; `:ws` = workspace id):
- `GET /health`
- `GET /workspaces`, `GET /workspaces/:ws`, `PATCH /workspaces/:ws/settings`
- `GET /workspaces/:ws/health`, `GET /workspaces/:ws/alerts`
- `POST /workspaces/:ws/crawl` `{ urls? }`, `POST /workspaces/:ws/refresh` `{ pageId?, overrideCooldown?, limit? }`
- `GET /workspaces/:ws/pages`, `GET /workspaces/:ws/pages/:pageId` (versions, cooldown status, publications)
- Approval inbox: `GET /workspaces/:ws/runs?state=&trigger=`, `GET /runs/:runId` (run, page, priority, hunks + claims +
  invariant violations + cannibalization + judge verdicts, per-hunk and page unified diff, eval, steps, publications,
  versions, gate/approval eligibility), `GET /runs/:runId/steps`, `GET /runs/:runId/preview?adapter=`,
  `POST /runs/:runId/hunks/:hunkId/review`, `POST /runs/:runId/bulk-approve`, `POST /runs/:runId/reject`,
  `POST /runs/:runId/publish` `{ adapterType? }`, `POST /runs/:runId/rollback` `{ publicationId? }`, `GET /runs/:runId/publications`
- Brand: `GET /workspaces/:ws/brand`, `GET /workspaces/:ws/brand/versions`, `GET /workspaces/:ws/brand/facts?q=&category=&limit=&offset=`,
  `GET /workspaces/:ws/brand/locked`, `GET /workspaces/:ws/brand/banned-claims`, `GET /workspaces/:ws/rules?status=`,
  `POST /rules/:ruleId/accept`, `POST /rules/:ruleId/dismiss`
- Reliability: `GET /workspaces/:ws/reliability` (engine.status + recent failures + dead letters), `GET /workspaces/:ws/schedule`,
  `GET /workspaces/:ws/cooldowns`, `GET /workspaces/:ws/costs?groupBy=purpose|page|prompt|run`, `GET /workspaces/:ws/events` (SSE),
  `GET /workspaces/:ws/cms/health`
- AEO & priorities: `GET /workspaces/:ws/aeo` (latest batch: 8×2×3 matrix, filtered competitors + excluded non-competitors,
  cited domains, costs), `GET /workspaces/:ws/priorities` (ranked, with `gscMode` + label on the response)
- GSC: `GET /workspaces/:ws/gsc/status`, `POST /workspaces/:ws/gsc/mode`, `GET /workspaces/:ws/gsc/oauth/authorize`,
  `GET /gsc/oauth/callback`, `POST /workspaces/:ws/gsc/sync`
- Evals: `GET /workspaces/:ws/evals/golden`, `GET /evals/rounds`, `GET /workspaces/:ws/evals/negative-controls`,
  `GET /workspaces/:ws/evals/cases?kind=`, `POST /workspaces/:ws/evals/run`, `GET /workspaces/:ws/evals/runs`
- Webhook receiver: `POST /webhook-receiver` (raw body!), `GET /webhook-receiver/deliveries`
