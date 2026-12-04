# Content Refresh Agent — Product & Architecture Spec

Authoritative specification for this repository. All coding agents and subagents must adhere to these product decisions, stack choices, and engineering invariants.

---

## 1. Product Wedge & Goal

Build an autonomous, human-in-the-loop **SEO + AEO Content Refresh Agent** modeled on the real engineering problems of an AI marketing agent platform (Maintouch):

- **Target user:** Growth / marketing engineer at a B2B SaaS with a 50–500 page blog/docs footprint and no dedicated SEO team.
- **Core wedge:** **Refreshing existing pages** (never blank-page new articles in v1). Refreshes produce clean diffs, preserve existing authority and links, and clearly showcase brand grounding, approval UX, evals, and recurring reliability.
- **Primary public showcase site (Step 1 + default seeded workspace):** `https://maintouch.com` (public sitemap with 367 URLs, SSR HTML, clear `/platform/*`, `/customers/*`, `/integrations`, `/pricing`, legal pages, and `/blogs/*` articles). Never mutate external websites — publishing targets a configured GitHub repo (or local git mirror) and/or signed webhook receiver.

---

## 2. Finalized Architectural Decisions (Non-Negotiable)

### 2.1 Stack (Single Backend, Clean Separation)
- **Monorepo:** `pnpm` workspaces:
  - `packages/shared` — Zod schemas, domain types, deterministic invariants, shared helpers.
  - `apps/api` — **TypeScript + Hono** REST & SSE API, **Drizzle ORM** on **PostgreSQL** (`maintouch` DB), **`pg-boss`** durable job queue + cron scheduler.
  - `apps/web` — **Vite + Svelte 5 (runes)** SPA talking directly to `apps/api`. No separate SvelteKit Node server.
- **Database:** Local PostgreSQL (`postgresql://rohith@localhost:5432/maintouch`, configurable via `DATABASE_URL`). `pgcrypto`, `pg_trgm`, and `vector` extensions are available.

### 2.2 Explicit Step-Persisted Durable State Machine (NO In-Memory `ToolRunner`)
- **Do NOT** use Anthropic's in-memory `ToolRunner` loop to orchestrate multi-step agent runs.
- Every refresh run is a durable state machine persisted in PostgreSQL (`refresh_runs`, `run_steps`) and advanced by **`pg-boss`** jobs:
  ```
  queued → crawling → prioritizing → drafting → verifying_claims → evaluating → awaiting_approval → publishing → published | rejected | failed
  ```
- Runs must survive process crashes/restarts and pause indefinitely at `awaiting_approval` without holding memory or open connections.
- **Idempotency & Reliability:**
  - Every publish operation uses a deterministic idempotency key (`runId + revisionHash + adapterType`) — never double-publish.
  - Step-level retries with exponential backoff + dead-letter recording on terminal failure.
  - Explicit **Health / Silent-Failure Checks**: surface expired GSC OAuth tokens, stale crawls, or failed recurring runs prominently in API and UI.
  - **Page Version History + One-Click Rollback** stored in Postgres before every publish.
  - **Token & Cost Ledger**: record model/provider, input/output tokens, estimated USD cost, and latency per step, per page refresh, and per AEO prompt probe.

### 2.3 "Week-After-Week" Guardrails
- **Page-level cooldowns:** Default 28-day cooldown after a page is published so weekly scheduled runs do not thrash pages before Google recrawls them (configurable per workspace; overrideable explicitly).
- **Locked pages & locked sections:** Auto-lock high-risk pages during crawl (`/`, `/pricing`, `/privacy-policy`, `/terms-of-service`, `/contact`, `/demo`) and allow locking specific sections (pricing tables, legal disclaimers, primary CTA blocks). The agent must reject any hunk touching locked pages/sections.
- **Cannibalization check:** Before proposing new H2/H3 topics or target keywords for a page, check across all crawled pages in the workspace (via normalized title/H1/slug/keyword overlap + trigram similarity) and flag any potential cannibalization conflict with the competing URL.

### 2.4 Surgical Section-Level Hunks + Claim Grounding + Rejection Feedback Loop (v1 Centerpiece)
- **Surgical diffs only:** The drafting agent outputs structured **section-level hunks**, never a full-page rewrite:
  - `sectionHeading`, `anchor`, `changeType` (`update_stats | add_aeo_answer | update_date_refs | tighten_structure | add_internal_link | clarify_comparison`), `originalText`, `proposedText`, `rationale`, `evidenceSignals`, `citedUrls`, `riskLevel`.
- **Deterministic Invariant Checker (runs on every candidate before LLM judge):**
  1. Preserves all existing internal links unless explicitly flagged dead (zero silent link drops).
  2. Never alters page URL/slug or canonical metadata.
  3. Never modifies locked pages or locked section anchors.
  4. Enforces diff budget (hunks must remain surgical, not >45% full-body replacement without explicit escalation).
  5. Enforces banned-claims blocklist from the Brand Profile.
  6. Validates clean Markdown/HTML structure and non-empty source anchor match against original page content.
- **Claim Verification Pass:**
  - Extract every new factual, numerical, date, integration, customer, or competitor claim introduced in `proposedText` (that was not already in `originalText`).
  - Cross-check each claim against the **Brand Fact Store** (extracted from crawled product/docs/customer pages) and the hunk's `citedUrls`.
  - Tag each claim as `verified` (with exact source URL + snippet), `needs_review` (weak support), or `ungrounded` (red flag — blocks auto-approval and highlights prominently in the approval inbox).
- **Rejection-to-Rule Feedback Loop:**
  - Reviewers can reject individual hunks (or a whole draft) with a structured reason code (`factual_error`, `off_brand_voice`, `wrong_intent`, `unverified_claim`, `locked_cta_touched`, `too_aggressive`, `cannibalization_risk`) + optional note.
  - Every rejection automatically:
    1. Proposes a concrete **Brand Profile Rule** (`proposed_rules` queue) that the user can accept into the active Brand Profile so future runs inherit the guardrail.
    2. Appends a **regression test case** to the workspace's Eval Golden Set (`eval_cases`) so future prompt/model changes are tested against past mistakes.

### 2.5 Auto-Built Brand Context (Zero Onboarding Forms)
- Built automatically from crawling the target site's product, platform, integrations, customer, and blog pages:
  - Voice & tone guidelines with real verbatim excerpts from the site.
  - ICP / target buyer summary.
  - Grounded **Brand Fact Store** (`brand_facts` table): structured facts (product capabilities, integrations, customer names, positioning) each tied to an exact `sourceUrl` and `evidenceSnippet`.
  - Allowed claims, banned claims, competitor framing rules, and locked pages/sections.
  - Editable in the UI (never requires manual upfront onboarding).

### 2.6 Data Integrations: GSC (Live OAuth + Fixture Replay) & Multi-Sample AEO Probing
- **Google Search Console Connector:**
  - Real OAuth2 flow + encrypted/stored refresh-token management + real GSC Search Analytics API client + token-expiry health check.
  - **Fixture / Replay Mode:** Built-in realistic GSC search-analytics replay dataset mapped to the actual crawled `maintouch.com/blogs/*` URLs (showing decaying clicks, position 8–20 striking-distance queries, CTR drops) so anyone testing locally or reviewing the demo can experience prioritization end-to-end in 60 seconds without OAuth credentials. Clearly labeled in the UI (`Fixture Replay` vs `Live GSC OAuth`).
- **Multi-Sample AEO Visibility Probing:**
  - Use **8–10 high-intent prompts × 2 engines/personas × 3 runs per prompt** (not 20 × 1 single-shot run).
  - Persist every individual run so the UI reports true mention stability (e.g., `2/3 runs`), citation URLs, competitor domains cited, and exact cost per prompt/run.
  - Feed AEO visibility gaps directly into the page refresh prioritization score alongside GSC decay/striking-distance and staleness.

### 2.7 Pluggable `CmsAdapter` Interface (NOT WordPress-Only)
Define a clean `CmsAdapter` interface (`preview`, `publish`, `rollback`, `healthCheck`) with two real implementations in v1:
1. **`GitHubPrAdapter` (Primary Demo Adapter):**
   - Renders the patched Markdown document from accepted hunks.
   - When configured with GitHub repo + token (`GITHUB_TOKEN`), creates a real branch, commits the diff, and opens a GitHub Pull Request (rollback creates a revert commit/PR).
   - In local/demo mode without external GitHub repo write permissions, operates against a real local Git content mirror repository (`.data/content-mirror.git` + working checkout) producing real git branches, commits, unified diffs, and real `git revert` rollbacks — verifiable via `git log` and `git diff`!
2. **`WebhookCmsAdapter` (Headless / Self-Publishing API Pattern):**
   - Sends HMAC-SHA256 signed JSON publish & rollback payloads to a configured CMS webhook URL (with a built-in loopback receiver `/api/webhook-receiver` for local end-to-end verification and delivery log inspection).

### 2.8 Pluggable `LlmProvider` Interface (Zero-Cost Local Execution + Production Anthropic SDK)
Define a clean `LlmProvider` interface (`generateStructured<T>`, `generateText`) with three adapters:
1. **`AnthropicProvider` (`@anthropic-ai/sdk`):** Production adapter with prompt caching (`cache_control: { type: "ephemeral" }`), structured JSON output validation via Zod, and exact token + USD cost tracking. Selected automatically when `ANTHROPIC_API_KEY` is set.
2. **`CliProvider` (Local Live Execution):** Uses installed local CLIs (`claude -p` or `agy -p --model gemini-3.8-flash-low --output-format json --json-schema ...`) when `LLM_PROVIDER=cli` or `ANTHROPIC_API_KEY` is unset. Must actually call the real model (never return canned fixtures) and record real latency + estimated token/cost metrics.
3. **`MockProvider`:** Strictly for fast deterministic automated unit tests (`NODE_ENV=test` / explicit test harness). **NEVER** used for Milestone 1 live evaluation, default workspace seeding, or interactive app runs.

---

## 3. Build Milestones & Verification Gates

Execution proceeds in **3 gated milestones**. An observer reviews and verifies each milestone before authorizing the next.

### Milestone 1 — Eval-First Validation & Grounded Core Pipeline
1. Scaffold pnpm monorepo (`packages/shared`, `apps/api`, `apps/web`), Drizzle schema + migrations, local Postgres `maintouch` DB setup.
2. Implement `LlmProvider` (`AnthropicProvider` + `CliProvider` + test-only `MockProvider`).
3. Implement respectful sitemap/HTML crawler and crawl `https://maintouch.com/sitemap.xml` (product/platform/customer/legal pages + blog posts) into Postgres.
4. Auto-extract the **Brand Fact Store** & Brand Profile from the real crawled pages.
5. Run real **Multi-Sample AEO Probes** (8 prompts × 2 engine personas × 3 runs) and persist mention stability + cited domains + costs.
6. Run **Candidate Prioritization** (combining freshness, AEO gap, GSC fixture signals, cooldown/lock/cannibalization checks) to select **5 real `maintouch.com/blogs/*` pages**.
7. Generate **surgical section-level refresh hunks** + run **Claim Verification** + **Deterministic Invariants** + **LLM-as-Judge Eval Rubric** on all 5 real pages.
8. Save the real outputs to `evals/golden-set.json` and a candid error-analysis report to `evals/report.md` (documenting actual failure modes found, deterministic pass rates, claim verification findings, and eval scores).
9. **Gate 1 checks:** `pnpm typecheck`, unit tests pass, Postgres contains real crawled `maintouch.com` data + Brand Facts + AEO runs + 5 surgical refresh drafts, and `evals/report.md` reflects real LLM outputs.

### Milestone 2 — Durable Workflow Engine, CMS Adapters & Feedback Loop (Backend)
1. Wire full **`pg-boss` + Postgres state-machine worker** covering all transitions (`queued` → `published`/`rejected`/`failed`), crash-resumable `awaiting_approval` pause/resume, scheduled weekly job with 28-day cooldowns, retries, DLQ, and idempotent publish locks.
2. Implement real **`GitHubPrAdapter`** (GitHub REST API + local real-git mirror mode) and **`WebhookCmsAdapter`** (HMAC-signed publish/rollback + loopback receiver) + version snapshots & one-click rollback.
3. Implement real **GSC OAuth2 + token-refresh client** + silent-failure health monitor + fixture replay toggle.
4. Implement the **Rejection-to-Rule Feedback Loop** (hunk rejection → proposed Brand Profile rule + automatic `eval_cases` regression entry) and eval runner endpoint.
5. Complete Hono REST + SSE API endpoints with Zod validation and integration tests against real local Postgres.
6. **Gate 2 checks:** `pnpm typecheck`, all unit + Postgres integration tests pass, live end-to-end API smoke test covers crawl → refresh run → hunk approval/rejection → proposed rule creation → git mirror publish → rollback → idempotent duplicate publish rejection.

### Milestone 3 — Svelte 5 Approval Inbox UI & End-to-End Verification
1. Build the **Vite + Svelte 5 (runes)** frontend (`apps/web`) wired to `apps/api`:
   - **Approval Inbox** (sub-1-minute decision UX: evidence banner, surgical hunk diffs, color-coded claim verification with source URLs, eval scores, hunk-level approve/edit/reject-with-reason, bulk approve, publish & rollback).
   - **Brand Context & Rules** (auto-crawled voice/facts with source URLs, locked pages/sections, banned claims, proposed rules from rejections with Accept/Dismiss).
   - **Runs & Reliability Console** (durable state machine timeline, SSE live updates, cooldowns, GSC health/token status, cost ledger per refresh & AEO prompt).
   - **AEO Visibility & Prioritization** (multi-sample mention matrix `k/3`, cited competitors, GSC striking-distance/decay ranking with Fixture vs OAuth indicator).
   - **Evals Suite** (deterministic checks, LLM-judge rubric scores, regression cases from rejections, run-eval trigger).
2. Polish visual design (crisp editorial/operational light or warm-neutral interface, clear typography, zero generic AI slop, responsive layout).
3. Write a concise, high-signal `README.md` covering product trade-offs, architecture, failure modes discovered during the 5-page eval, eval scores, and quickstart commands.
4. **Gate 3 checks:** `pnpm typecheck`, `pnpm build`, all tests pass, API + Web start cleanly, and real headless browser verification confirms all 5 views render real `maintouch.com` data with zero console/network errors and working approve/reject/publish/rollback flows.

---

## 4. Strict Engineering & Anti-Sabotage Rules

- **No fake data masquerading as live execution:** Crawls, Brand Fact Store extraction, AEO probing, and 5-page surgical refreshes MUST run against real `maintouch.com` HTML and a real LLM (`AnthropicProvider` or `CliProvider`).
- **No shortcuts on core differentiators:** Surgical hunks, deterministic invariants, claim verification against Brand Fact Store, rejection-to-rule feedback, cooldowns/locks/cannibalization, durable `pg-boss` state machine, and rollback MUST all be genuinely implemented and tested.
- **No git attribution:** Never add `Co-Authored-By` or AI attribution trailers to commits.
- **No scope creep:** No blank-page new article generator, no backlink outreach, no paid ads, no WordPress plugin, no technical SEO site-audit crawler.
