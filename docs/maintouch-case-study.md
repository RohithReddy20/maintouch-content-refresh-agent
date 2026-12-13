> Historical Maintouch work sample. For current installation and arbitrary-site workflows, use the [main README](../README.md). Commands and defaults below describe the original experiment.

# Maintouch content refresh agent

I built this project for Maintouch’s Full-Stack Engineer role. It crawls a marketing site, checks proposed edits against the company’s own sources, and gives an editor the final call on what to publish. It uses TypeScript, Hono, Svelte 5, PostgreSQL and pg-boss.

On December 4, 2026, the agent crawled 207 pages on maintouch.com. It flagged 40 of 97 blog posts for offer language the pricing page did not substantiate. The agent leaves that wording in place so the person responsible for pricing can confirm the offer.

[Read the findings](findings/README.md) · [Inspect all 40 URLs and excerpts](findings/offer-copy.csv) · [Read the evaluation report](../evals/report.md)

![Approval inbox showing a proposed edit, its five verified claims, and the evidence available to the reviewer](approval-inbox.png)

## What it is

B2B SaaS blogs decay quietly. Posts lose Google Search Console clicks as positions slip and CTR drops, and they are
missing from the answers AI engines give to buyer questions. Teams without a dedicated SEO function notice late. The
usual fix is to regenerate the article, which throws away the links, structure and authority the page already earned
and adds claims nobody checked.

This agent refreshes existing pages instead. It ranks pages by GSC decay, striking-distance queries, AEO visibility
gaps and staleness. For each page it proposes surgical, section-level hunks: update a stat, answer a question where it
is asked, fix a date, add an internal link. Every new claim is checked against a Brand Fact Store built from the site
itself. Deterministic invariants block unsafe edits, and an LLM judge scores the draft. Nothing ships until a human
approves each hunk. Each rejection becomes a proposed brand rule and a regression eval case.

## Architecture

```mermaid
flowchart TB
  subgraph signals["Signals"]
    crawler["Crawler<br/>sitemap, robots, polite fetch, HTML to Markdown, auto-locks"]
    facts["Brand Profile + Fact Store<br/>each fact has a source URL and verbatim snippet"]
    gsc["GSC<br/>fixture_replay or live_oauth"]
    aeo["AEO probes<br/>8 prompts × 2 engines × 3 samples"]
    prio["Prioritizer<br/>GSC decay, striking distance, AEO gap, staleness<br/>guards: locks, cooldown, run lock, cannibalization"]
  end
  crawler --> facts & prio
  gsc & aeo --> prio
  subgraph sm["Refresh run, persisted in Postgres: one pg-boss job per step"]
    direction LR
    queued --> crawling --> prioritizing --> drafting --> verifying_claims --> evaluating --> awaiting_approval
    awaiting_approval --> publishing --> published
    awaiting_approval --> rejected
    failed
  end
  crawler --> crawling
  prio --> prioritizing
  drafting -.->|"non-retryable error or retries exhausted"| failed
  llm{{"LlmProvider<br/>claude CLI (CliProvider) or Anthropic SDK"}}
  drafter["Drafter<br/>section-level hunks"]
  verifier["Claim verifier<br/>LLM + deterministic fact-id / snippet check"]
  judge["LLM judge<br/>6-dimension rubric, per-hunk verdicts"]
  inv["6 deterministic invariants<br/>hard gate"]
  drafting --- drafter
  verifying_claims --- verifier
  evaluating --- inv & judge
  drafter & verifier & judge -.- llm
  facts --> drafter & verifier
  gate["Approval gate (runApprovalEligibility)<br/>6 invariants on a live re-check, 0 ungrounded claims,<br/>judge verdict present and not reject"]
  ui["Svelte 5 UI: Approval Inbox<br/>approve, edit or reject each hunk, bulk approve"]
  awaiting_approval --> gate --> ui
  ui -->|"publish"| publishing
  publishing --> cms["CmsAdapter, key runId:revisionHash:adapterType<br/>GitHub PR (REST) or local git mirror, or HMAC-signed webhook"]
  cms --> rollback["Rollback<br/>git revert or webhook rollback + page_versions restore"]
  ui -->|"reject with reason"| fb["Proposed rule + regression eval case"]
  fb -->|"accept"| profile["New active brand profile version"]
  profile --> drafter
  sm -.->|"pg_notify in the same transaction"| pg[("Postgres LISTEN/NOTIFY")]
  pg --> sse["SSE /api/workspaces/:ws/events"] --> ui
```

A run at `awaiting_approval` holds no job, timer or connection. Publishing starts only from an explicit request. On start,
and every 10 minutes after, a resume sweep re-enqueues any run that a crash interrupted.

### Package map

| Path | Contents |
|---|---|
| `apps/api/src/crawler` | Sitemap and robots, polite fetcher, HTML to Markdown, page classification |
| `apps/api/src/brand` | Brand Profile and Fact Store extraction |
| `apps/api/src/aeo` | Buyer-prompt generation, multi-sample probes, mention and citation parsing, competitor filter |
| `apps/api/src/gsc` | Fixture replay dataset, OAuth2, Search Analytics client, weekly sync, status |
| `apps/api/src/prioritize` | Priority score (GSC decay 0.35, AEO gap 0.30, striking distance 0.20, staleness 0.15) and guards |
| `apps/api/src/refresh` | State machine, step pipeline, drafter, verifier, judge, versioned prompts |
| `apps/api/src/llm` | `AnthropicProvider`, `CliProvider`, test-only `MockProvider`, AEO answer engines, pricing, cost ledger |
| `apps/api/src/worker` | pg-boss `WorkflowEngine`: one-step advance jobs, resume sweep, weekly schedule, dead letters |
| `apps/api/src/publish`, `cms` | Publish preconditions, preview, idempotency, rollback; GitHub PR and webhook adapters, loopback receiver |
| `apps/api/src/feedback` | Hunk review, the shared approval gate, rejection to rule and regression case, rule acceptance |
| `apps/api/src/evals` | Negative controls, golden set, metrics, round comparison, suite runner |
| `apps/api/src/health` | Health monitor and deterministic site-level findings |
| `apps/api/src/events` | Postgres LISTEN/NOTIFY event bus |
| `apps/api/src/{routes,api}`, `server.ts`, `main.ts` | Hono routes, Zod validation, queries, uniform errors; process entry |
| `apps/api/src/{db,lib}` | Drizzle schema (19 tables) and migrations; AES-256-GCM secrets at rest |
| `apps/api/src/scripts` | `m1-run`, `verify-db` (`m1:verify`), `m2-smoke`, `m2-verify`, `crawl-only` |
| `apps/web` | Vite + Svelte 5 (runes) SPA: typed API client in `src/lib/api/`, views in `src/views/` |
| `packages/shared` | Zod schemas and types, the 6 invariants, claim grounding, hunk applier, cannibalization, text utilities |
| `evals/` | `report.md`, `golden-set.json`, `metrics.json`, `negative-controls.json`, `rounds/`, `m2-smoke-report.json` |
| `docs/` | `product-spec.md`, `m1-`/`m2-`/`m3-contracts.md`, `m2-api.md` (REST and SSE contract) |

## Key product and engineering trade-offs

- **Hunks, not rewrites.** The drafter emits section-level hunks: a verbatim `originalText` slice plus its
  `proposedText`. A deterministic applier applies them. *Why:* links, anchors and earned authority survive, and review
  becomes reading a diff. In M1, diffs touched 3–9% of body characters against a 45% budget. *Cost:* structural
  problems are out of reach. Cannibalization clusters need consolidation, which no per-page refresh can do.
- **Deterministic checks decide; the judge advises.** Six invariants are hard gates: internal links preserved,
  URL and canonical unchanged, locked content untouched, diff budget, banned claims, structure and anchor match. A
  claim counts as `verified` only with a real `brand_facts` id or a verbatim snippet. The judge's scores and verdicts
  inform the reviewer. Its only hard effect is that a missing or `reject` verdict makes a hunk ineligible. *Why:*
  these checks are reproducible, can be mutation-tested, and cannot be argued out of a verdict. *Cost:* they see only
  what they were built to see. Removals go unchecked: a hunk that dropped "2024" from a statistic passed every gate,
  and only the judge caught it.
- **Offer copy is locked, with one site-level finding (policy a).** Pricing and offer lines count as locked content.
  Contradictions go to the run summary and to a single `offer_copy_contradiction` alert for the pricing owner. *Why:*
  the blog contradicts `/pricing`, and across 2 rounds the drafter tried to rewrite that copy in 8 hunks on 3 of 5
  pages. Which side is stale is a business decision, not a content diff. *Cost:* stale offer copy stays live until
  someone acts, and a third-party price (a contractor's "$2,000/month") also trips the check, a safe-side false positive.
- **One strict approval gate, shared by the badge and bulk approve.** A hunk is clean-approvable only if all 6
  invariants pass on a live re-check of what would ship, it has 0 ungrounded claims, and a judge verdict exists and is
  not `reject`. `runApprovalEligibility` backs both the inbox badge and `POST /runs/:id/bulk-approve`, so the two
  cannot disagree. *Why:* M1 showed that a page can pass the eval gate with "revise" hunks inside it. *Cost:* more
  hunks need individual attention. `override: true` exists, but the response lists each overridden hunk.
- **One pg-boss job per step.** The advance handler reads `refresh_runs.state` and runs exactly one step. That step
  writes its rows and its transition in one transaction, then enqueues the next step, keyed by run id. Errors get an
  in-process backoff first, then pg-boss retries, then a dead-letter queue. *Why:* a crash loses nothing, and a run
  can wait for approval for weeks with no memory held. *Cost:* each step must be re-entrant, every step adds a queue
  hop, and a step cut off mid-LLM-call pays for that call again when it resumes.
- **Publish idempotency keys.** The key is `runId:revisionHash:adapterType`, with a unique constraint and
  `INSERT … ON CONFLICT DO NOTHING`. The losing publisher never calls the adapter. *Why:* a crash between "the CMS
  accepted it" and "the DB recorded it" must not double-publish. In the M2 smoke run, a duplicate publish request
  returned HTTP 200 `alreadyPublished`, and there was still exactly 1 publication row. *Cost:* every adapter has to
  dedupe on its own too. The git mirror greps commit messages for the key, and the webhook receiver dedupes on key
  and event. A real CMS may not offer that.
- **Scheduling is opt-in.** A weekly cron per workspace exists but is off by default, capped by `scheduleMaxRuns`,
  with a 28-day cooldown after each publish. *Why:* every scheduled run spends real LLM budget (about $1.39 per
  refreshed page in M1), and pages shouldn't churn before Google recrawls them. *Cost:* "week after week" is a
  setting someone has to turn on, not the default.
- **Fixture replay vs live GSC, labelled honestly.** Without OAuth credentials, the prioritizer runs on a seeded,
  deterministic fixture over the real blog URLs. Every row is stored as `fixture_replay`, and every response and view
  shows "Fixture Replay". Live mode is real OAuth2 with encrypted tokens and a weekly Search Analytics sync. *Why:*
  anyone can exercise prioritization end to end, and nobody mistakes synthetic data for real data. *Cost:* every M1
  priority, and the "CTR decline" reasons the drafter cites, are synthetic.
- **CLI provider with prompt caching via `--system-prompt`.** Without `ANTHROPIC_API_KEY`, `CliProvider` runs
  `claude -p`. It passes the system prompt plus `cachedContext` (Brand Profile and Fact Store, about 80k tokens) as
  `--system-prompt`, and sends only the call-specific prompt on stdin. *Why:* local runs need no setup and use real
  models, and the prefix stays identical across calls, so the cache can reuse it. M1 put the context in the user turn
  and re-wrote the cache on every call. *Cost:* CLI accounting differs from the SDK's. `inputTokens` counts only
  uncached tokens, cost is the CLI-reported `total_cost_usd`, and codex AEO costs are estimates.

## Real findings on maintouch.com

Sources: `evals/report.md` (M1: 5 pages × 2 rounds, prompts v1 and v2, §14–15 M2 addenda) and
`evals/m2-smoke-report.json` (one live M2 run). The GSC signals in these runs come from fixture replay.

- **Offer copy contradicts `/pricing` on 40 of 97 blog posts.** `/pricing` and every Brand Fact describe a 5-day free
  trial on a $149/month plan, with no free tier. The blog advertises a "free tier: 35 prompts, free for a full year".
  M1 reported 47 of 97 using a plain regex over all blog text. That count included competitors' offers, generic
  remarks and other tools' rows in comparison tables. The M2 detector counts only claims it can attribute to
  Maintouch, and skips questions and negated lines. 45 posts contain offer language, and 40 of them attribute it to
  Maintouch (§15).
- **Negative controls catch 65/65 injected corruptions in both rounds.** That is 50/50 across 10 invariant controls
  and 15/15 across 3 claim-layer controls. The controls and the eval found real gate bugs:
  - On the first pass `uncovered_statistic` was caught **0/5**. An injected "87%" was rated `needs_review` because "87"
    appeared on an unrelated crawled page. Token grounding is now limited to Brand Facts, the page itself and the
    pages the hunk cites.
  - In round 2 the judge tagged 2 hunks `locked_cta_touched`. The gate caught one, for a partly wrong reason: its
    price regex matched a contractor's "$2,000/month". It missed the other. Two more hunks with the same free-tier to
    paid-plan rewrite passed the gate, and the judge accepted them. After the offer-copy fix, a re-check flags 4 R1
    hunks and 4 R2 hunks.
  - `baselineRealViolations` is 2 in both rounds under the current gate. These are real drafter violations, not gate
    false positives.
- **CLI prompt caching: about 10× cheaper on the second call.** Two real `claude -p` (haiku) calls shared an
  18k-token context. Call 1 wrote 18,060 cache tokens for $0.0036. Call 2 read 17,235 cache tokens and wrote 825 for
  $0.00034.
  - On the real M2 smoke refresh (`/blogs/schema-ai-search-citation-guide`, 3 calls, $1.36: judge $0.58, draft $0.39,
    verify $0.38), cache reads were 80,743 tokens against 241,732 cache-write tokens, a 25% read share. M1's 30
    refresh calls had a 1.4% read share (34,582 read against 2,526,340 written).
  - Caveat from the report: this is one run, not a controlled A/B. Draft, verify and judge use different system
    prompts, so most of the saving will come from repeated calls of the same kind across pages in a batch.
- **2 of 5 pages pass the eval gate, in both rounds.** The mean judge score went from 3.57 to 3.60, which is noise:
  per-page scores moved by up to ±0.83 between rounds, with n = 5.
  - The three failing pages failed on 3 ungrounded claims (structured-data), a mean below 3.5 with
    `seo_aeo_value` = 2 (how-to-do-seo-yourself), and the locked-content invariant (profound).
  - Prompt v2 is justified by the failure modes it removed (plan conflation, unsourced freshness stamps, anchor
    cannibalization), not by the score.
  - The M2 smoke run produced 3 hunks: 2 eligible and 1 blocked by `diff_budget`.
- **AEO: 0/48 brand mentions and 0/48 citations of maintouch.com** across 8 buyer prompts and both engine families.
  - With the M2 non-competitor filter applied, the engines name Profound 33, Peec AI 30, Otterly.AI 26, Ahrefs Brand
    Radar 25, Scrunch AI 16 and AthenaHQ 14. Google Search Console, GA4, Capterra, G2 and ChatGPT are excluded.
  - Tool use and live web search were off. This measures parametric visibility, not live retrieval.
- **Cannibalization: 10 clusters.** 4 come from M1 run conflicts (GEO/AEO tools, Profound alternatives, schema /
  structured data, Google-penalty ~ Perplexity). 6 come from blog title/H1 overlap (brand-visibility tools, AEO vs SEO,
  Profound pricing, cited in AI Overviews, SEO funnel, Fable 5 ~ Codex 5.5). **Known false positive:** Fable 5 ~ Codex
  5.5, reviews of two different products built on the same title template. Clusters need a consolidate-or-redirect
  decision, which a refresh cannot make.
- **Cost.** The M1 ledger totals $23.32 in 139 `llm_cost_ledger` rows across both rounds. Refresh LLM cost was $7.19
  in R1 and $6.93 in R2: about $1.39 per refreshed page (draft + verify + judge), of which the judge (opus, about
  $0.62 per call) is 42%. AEO probing cost $7.48, but $6.37 of the batch's $6.88 is a codex estimate, an upper bound
  rather than a bill.

## Quickstart

Prerequisites:

- Node ≥ 22, and pnpm (pinned in `packageManager`; `corepack enable` picks it up).
- PostgreSQL with the `pgcrypto`, `pg_trgm` and `vector` extensions available. Migrations run `CREATE EXTENSION IF NOT
  EXISTS` for all three, so the role needs permission to create them.
- git, because the GitHub adapter's local mirror runs real git.
- An LLM: the `claude` CLI, logged in (`CliProvider`, the default), or `ANTHROPIC_API_KEY` (`AnthropicProvider`).
  The `codex` CLI is optional (second AEO engine); without it those probes fall back to Claude haiku.

Nothing loads `.env` automatically: the API reads `process.env`. Copy the example file, edit it, and export it.

```sh
pnpm install
createdb maintouch
cp .env.example .env && $EDITOR .env      # at least DATABASE_URL (the default names user "rohith")
set -a; . ./.env; set +a
pnpm db:migrate                           # extensions + Drizzle migrations (19 tables)
pnpm m1:run                               # seed: real crawl of maintouch.com + real LLM spend (see below)
pnpm dev                                  # API on :3001 and web app on :5173
```

`pnpm m1:run` crawls maintouch.com, extracts the Brand Profile and Fact Store, runs AEO probes, loads the GSC fixture,
and drafts 5 refreshes. **It spends real LLM money:** the reference seed cost $23.32 (report §11) for brand extraction,
AEO probes and two refresh rounds. Stages are resumable and reuse existing outputs. A new eval round is
`pnpm --filter @maintouch/api run m1:run --stages refresh,artifacts --fresh`. To run one side alone, use
`pnpm dev:api` or `pnpm dev:web`.

Verification:

```sh
pnpm typecheck    # tsc for api/shared; svelte-check --fail-on-warnings for web
pnpm test         # vitest; DB tests use throwaway workspaces + pgboss_test_* schemas; MockProvider only
pnpm build        # API: tsc with noEmit (a type-check); web: vite production build
pnpm m1:verify    # read-only: Postgres holds real maintouch.com data
pnpm m2:verify    # read-only: 19 tables, migrations, seeded workspace untouched, no test leftovers
pnpm m2:smoke     # live HTTP flow in a disposable clone workspace: real LLM spend
pnpm e2e          # Playwright vs the running `pnpm dev` (API :3001 + web :5173): 5 views read-only on the seed,
                  # then reject → accept rule → bulk approve → publish → rollback on a disposable clone
```

`m2:verify` asserts the exact counts of the reference seed (207 pages, 607 facts, 6,252 GSC rows, 5 runs awaiting
approval with 19 pending hunks), so a fresh seed against today's site will differ. `m2:smoke` uses the API at
`API_BASE_URL` or starts one, fails if the seeded workspace changed, and writes `evals/m2-smoke-report.json`.
Mutating UI and E2E flows run only against a disposable clone workspace (see `docs/m3-contracts.md`).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgresql://rohith@127.0.0.1:5432/maintouch` | Postgres over TCP |
| `ANTHROPIC_API_KEY` | unset | If set, `AnthropicProvider` (SDK, with cache breakpoints) is selected; otherwise `CliProvider` |
| `LLM_PROVIDER` | unset | Force `anthropic` or `cli`. `mock` is refused outside `NODE_ENV=test` |
| `PORT` | `3001` | API port |
| `PGBOSS_SCHEMA` | `pgboss` | pg-boss schema for the dev worker (tests use isolated `pgboss_test_*` schemas) |
| `WORKER_ENABLED` | `true` | `false` starts the engine with no workers: routes still enqueue, but nothing executes |
| `ENGINE_DISABLED` | unset | `true` serves the API without pg-boss; worker-backed mutations return 503 `worker_unavailable` |
| `API_BASE_URL` | `http://127.0.0.1:3001` | Public API URL: target of the webhook loopback receiver; the API `m2:smoke` calls |
| `APP_BASE_URL` | `http://localhost:5173` | Where the GSC OAuth callback page links back to |
| `MAINTOUCH_ENCRYPTION_KEY` | unset | 32-byte base64 key for GSC tokens and webhook secrets; if unset, a key file is generated under `.data/secrets/` |
| `GITHUB_TOKEN`, `GITHUB_REPO` | unset | Both set (`owner/name`): GitHub REST mode opens real PRs. Unset: local git mirror under `.data/content-mirror/<workspaceId>` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | unset | GSC OAuth. Unset: fixture replay only |
| `GOOGLE_REDIRECT_URI` | `http://localhost:3001/api/gsc/oauth/callback` | OAuth callback |
| `GSC_OAUTH_STATE_SECRET` | unset | HMAC key for the OAuth `state`; if unset, generated in `.data/secrets/oauth-state.key` |
| `VITE_API_BASE` (web) | unset | Optional direct API origin, such as `http://localhost:3001` (the API allows CORS from :5173). Unset: same-origin `/api` through the Vite proxy |
| `API_PROXY_TARGET` (web) | `http://localhost:3001` | Vite dev proxy target for `/api` |

Less common settings: `HOST`, `MAINTOUCH_DATA_DIR`, `CLAUDE_CLI_BIN`, `CODEX_CLI_BIN`, `LLM_CLI_CONCURRENCY`,
`LLM_CLI_TIMEOUT_MS` and `AEO_CONCURRENCY` (see `apps/api/src/main.ts`, `src/lib/crypto.ts` and `src/llm/`).

## The UI

A Svelte 5 SPA with hash routes (`#/inbox`, `#/brand`, `#/runs`, `#/aeo`, `#/evals`; workspace via `#/<view>?ws=`). It
updates live over SSE and refetches REST state on reconnect. Every number on screen comes from the API.

The visual system follows maintouch.com's own brand: orange means "your move", and verification is drawn as pixels
(one square per claim, sample or case). The direction, tokens and the research behind them are in
[`DESIGN_PLAN.md`](../DESIGN_PLAN.md) and [`docs/design/`](design/).

- **Approval Inbox:** a run queue by state. For each run: per-hunk diffs with color-coded claim verification and
  source URLs, invariant results, judge verdicts and an eligibility badge. From there, approve, edit or reject a hunk
  with a reason, or bulk approve with an explicit override. Publish to GitHub PR or webhook after a preview, roll
  back, or reject the whole run.
- **Brand Context & Rules:** the active brand profile and its version history, a searchable Fact Store with source
  URLs, locked pages and sections, banned claims, proposed rules from rejections (accept or dismiss), the offer-copy
  and cannibalization findings, and workspace settings.
- **Runs & Reliability:** health alerts, worker status, per-run step timelines, the cost ledger, crawl and refresh
  triggers, publications and webhook deliveries.
- **AEO Visibility & Prioritization:** the 8 × 2 × 3 mention matrix, named competitors with the excluded
  non-competitors in a drawer, the ranked refresh candidates, and the GSC mode toggle (Fixture Replay / Live GSC OAuth)
  with connect and sync.
- **Evals:** the round 1 vs round 2 comparison, negative controls, eval cases including regressions from rejections,
  and a trigger to run suites, with an optional judge that spends LLM tokens.

## Limitations and what's next

- **No auto-approval.** The 2/5 page pass rate and the unmeasured judge variance argue against it. Every publish needs
  a human.
- **GitHub REST mode and Google OAuth / Search Console are verified only against in-process emulators** of the real
  wire protocol, not against github.com or Google. The smoke run published through the local git mirror, and no live
  GSC sync has run, so priorities still rest on fixture data.
- **Prompt v3 has not been evaluated.** It keeps a source's original year, locks offer copy in the prompt, and caps
  `add_aeo_answer` at 2 sentences. It ships in M2, and the next eval round measures it against v2.
- **The cannibalization detector has a known false positive** (Fable 5 ~ Codex 5.5). Findings can't be dismissed yet.
- **The judge is the only check on removals and subject fit.** It is one opus call with no measured variance. The
  verifier is good at "is this fact in the store?" and weak at "is it used for the right subject?".
- **Small samples.** AEO measures parametric answers only, and 3 samples per engine and prompt are enough to say
  "absent", not to compare rates. 5 pages × 2 rounds supports qualitative error analysis, not score deltas.
- **Next:** measure judge test–retest variance (3 runs on fixed drafts) before changing thresholds. Then run the v3
  eval round, add a `title_meta` change type for striking-distance pages, add a "meaning-changing removal" rubric
  check, connect a real GSC property, and add a dismiss action for site findings.
