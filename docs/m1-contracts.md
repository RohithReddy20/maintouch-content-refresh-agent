# M1 Module Contracts (internal, for parallel implementers)

Authoritative product rules: `docs/product-spec.md`. Domain Zod schemas: `packages/shared/src/schemas.ts`.
DB schema: `apps/api/src/db/schema.ts`. LLM interfaces: `apps/api/src/llm/types.ts`. **Do not edit those
three files** — if you need a change, report it in your final message instead.

Conventions: ESM TypeScript, `moduleResolution: Bundler`, relative imports end in `.js`
(e.g. `import { x } from "./text.js"`). Strict mode + `noUncheckedIndexedAccess`. Tests use vitest
(`*.test.ts` next to sources). No `any` unless unavoidable. DB URL: `postgresql://rohith@127.0.0.1:5432/maintouch`
(TCP; never the unix socket).

## packages/shared (pure, no I/O)

### `src/text.ts`
```ts
export function normalizeWhitespace(s: string): string;            // collapse all whitespace runs to " ", trim
export function normalizeForMatch(s: string): string;              // normalizeWhitespace + curly quotes→straight, dashes (–—)→"-", nbsp→space, lowercase
export function containsVerbatim(haystack: string, needle: string): boolean; // normalizeForMatch-based substring test; also tolerant of markdown emphasis/link syntax differences (strip `*`, `_`, `[`, `]`, `(url)` before comparing)
export function stripMarkdown(md: string): string;                  // plain text (drop link urls, emphasis, heading hashes, table pipes)
export interface MdLink { text: string; href: string; }
export function extractMarkdownLinks(md: string): MdLink[];         // [text](href) incl. inside lists/tables; ignores images ![..](..)
export function normalizeUrl(href: string, base: string): string | null; // absolute, strip hash + query tracking params, strip trailing slash (except root); null for mailto:/tel:/javascript:
export function isInternalUrl(url: string, siteOrigin: string): boolean; // same registrable host (www-insensitive)
export function extractHeadings(md: string): { level: number; text: string }[]; // ATX headings (#..######)
export function tokenize(s: string): string[];                       // lowercase word tokens, stopwords removed (small built-in EN list), simple plural stripping
export function sha256Hex(s: string): string;                        // use globalThis.crypto? NO — must be sync: implement via a small pure-TS SHA-256 (or node:crypto is NOT allowed in shared). Provide a pure implementation.
```

### `src/hunks.ts` — surgical hunk applier
```ts
import type { PageSection, RefreshHunk } from "./schemas.js";
export interface HunkLocation { hunkIndex: number; anchor: string; sectionIndex: number; start: number; end: number; } // offsets into section.markdown
export type LocateError = { hunkIndex: number; reason: "anchor_not_found" | "original_not_found" | "original_ambiguous" | "empty_original" | "overlap"; detail: string };
export function locateHunks(sections: PageSection[], hunks: RefreshHunk[]): { locations: HunkLocation[]; errors: LocateError[] };
// Exact match first; then whitespace-tolerant match (map normalized match back to original offsets).
// add_aeo_answer / add_internal_link hunks MAY use a non-empty originalText that is an existing paragraph which the proposedText
// contains (insertion = replace paragraph with paragraph + new content). Empty originalText is an error (no blind inserts).
export function applyHunks(sections: PageSection[], hunks: RefreshHunk[]): { sections: PageSection[]; applied: number[]; errors: LocateError[] };
// Applies all locatable, non-overlapping hunks (right-to-left within a section so offsets stay valid). Never touches other sections.
export function renderSectionsMarkdown(h1: string, sections: PageSection[]): string; // "# h1\n\n" + intro + "## heading\n\n" + body..., matching crawler's page.markdown layout
export function diffStats(sections: PageSection[], hunks: RefreshHunk[]): { bodyChars: number; replacedChars: number; insertedChars: number; ratio: number };
// ratio = (sum of originalText lengths of located hunks + max(0, proposed - original) growth) / bodyChars ... define precisely in code + test; must be 0..N and documented.
export function revisionHash(hunks: Pick<RefreshHunk, "anchor" | "originalText" | "proposedText">[]): string; // stable sha256 over canonical JSON
export function unifiedDiff(before: string, after: string, label?: string): string; // simple line-based unified diff (LCS) for reports/UI
```

### `src/invariants.ts` — deterministic invariant checker (spec §2.4, all 6)
```ts
import type { ParsedPage, RefreshHunk, InvariantReport } from "./schemas.js";
export interface InvariantContext {
  page: Pick<ParsedPage, "url" | "path" | "canonicalUrl" | "sections" | "internalLinks" | "locked" | "lockedSections" | "markdown">;
  hunks: RefreshHunk[];
  siteOrigin: string;                 // "https://maintouch.com"
  lockedPaths: string[];              // workspace-level locked page paths (AUTO_LOCKED_PATHS + profile.lockedPages)
  lockedAnchors: string[];            // workspace/profile locked section anchors for this page (plus page.lockedSections)
  bannedClaims: string[];             // phrases/patterns; plain phrases are case-insensitive substring; "/regex/flags" strings are regexes
  deadLinks?: string[];               // internal URLs explicitly flagged dead (allowed to drop)
  diffBudget?: number;                // default 0.45
}
export function checkInvariants(ctx: InvariantContext): InvariantReport;
```
Rules:
1. `internal_links_preserved`: every internal link href present in a hunk's `originalText` must still be present in its `proposedText` (unless in `deadLinks`). Relative and absolute forms are equivalent (normalizeUrl). Report dropped hrefs per hunk.
2. `url_canonical_unchanged`: no hunk may target reserved anchors (`__meta`, `__title`, `__canonical`, `__slug`, `__frontmatter`); proposedText must not contain `<link rel="canonical"`, `canonical:`/`slug:` front-matter lines, or `<meta`; page.canonicalUrl must equal page.url's canonical form (report when the page itself already mismatches but don't blame hunks).
3. `locked_content_untouched`: fail every hunk if `page.locked` or page.path ∈ lockedPaths; fail hunks whose anchor ∈ lockedAnchors ∪ page.lockedSections; also fail hunks whose originalText contains CTA/pricing/legal markers inside locked sections.
4. `diff_budget`: diffStats ratio ≤ diffBudget (default 0.45); also any single hunk replacing > 60% of its section's body when the section > 400 chars is flagged.
5. `banned_claims`: any banned phrase/regex that matches proposedText but NOT originalText → fail (pre-existing text isn't the hunk's fault).
6. `structure_and_anchor_match`: anchor exists in page.sections; originalText non-empty and located verbatim (via locateHunks) in that section; proposedText is well-formed Markdown: balanced ``` fences, balanced [ ] ( ) in links, no `<script`/`<iframe`/`<style`, no H1 (`# `) lines, no heading deeper than ###### and no heading level jump of > 1 below the section's level; no empty proposedText.
`InvariantReport.passed` = all checks passed. `hunkPassed[i]` = hunk i not in any `offendingHunks`.

### `src/cannibalization.ts`
```ts
export function trigrams(s: string): Set<string>;               // pg_trgm-compatible: lowercase, non-alnum → space, each word padded "  w " → 3-grams
export function trigramSimilarity(a: string, b: string): number; // |A∩B| / |A∪B| (pg_trgm similarity())
export function tokenOverlap(a: string, b: string): number;      // Jaccard over tokenize()
export interface CannibalizationPage { url: string; title: string; h1: string; path: string; headings: string[]; keywords?: string[] }
export interface CannibalizationOptions { warnThreshold?: number; blockThreshold?: number } // defaults: warn 0.45, block 0.7 on max(trigramSim, tokenOverlap) — tune with tests
export function findCannibalization(candidates: string[], selfUrl: string, corpus: CannibalizationPage[], opts?: CannibalizationOptions): CannibalizationConflict[];
// Compares each candidate (new H2/H3 heading or target keyword) against every OTHER page's title, h1, slug (path last segment, hyphens→spaces), headings, keywords. Skips selfUrl. Returns sorted by similarity desc, de-duplicated per (candidate, competingUrl) keeping strongest match.
export function newHeadingsIntroduced(originalText: string, proposedText: string): string[]; // headings present in proposed but not in original (normalized compare)
export function findPageClusters(pages: CannibalizationPage[], threshold?: number): { urls: string[]; reason: string }[]; // page-vs-page title/h1/slug overlap clusters (for prioritizer dedupe)
```

### `src/claims.ts`
```ts
import type { ClaimVerification, LlmClaimJudgement, RefreshHunk, StoredBrandFact } from "./schemas.js";
export interface ClaimToken { hunkIndex: number; token: string; kind: "number" | "percent" | "currency" | "year" | "date" | "proper_noun" }
export function extractNewClaimTokens(hunks: RefreshHunk[], knownEntities?: string[]): ClaimToken[];
// Tokens in proposedText that do not occur in originalText: numbers (incl. 3x, 10k, 1,200), percents, currency, years (19xx/20xx), month-year dates,
// and Capitalized multi-word proper nouns / product names not at sentence start (best-effort; skip common words & known brand name).
export interface EvidenceCorpus { facts: StoredBrandFact[]; pageTextByUrl: Record<string, string> } // pageTextByUrl: crawled page markdown keyed by normalized URL
export function finalizeClaims(judgements: LlmClaimJudgement[], hunks: RefreshHunk[], corpus: EvidenceCorpus, tokens: ClaimToken[]): ClaimVerification[];
// Deterministic post-processing of the LLM verifier output:
//  - "verified" requires evidence: factId must exist in corpus.facts (then sourceUrl/evidenceSnippet are taken from the fact), OR
//    evidenceSnippet must be containsVerbatim() in pageTextByUrl[sourceUrl] where sourceUrl is a crawled page. Otherwise downgrade to
//    "needs_review" with downgradedFrom="verified", evidenceVerbatim=false.
//  - A claim's hunkIndex must be valid, else drop it.
//  - Any ClaimToken (number/percent/currency/year/date) not covered by some claim text of the same hunk (token substring of claim, normalized)
//    becomes an extra claim with origin="deterministic", status="needs_review" (or "ungrounded" for percent/currency/number tokens with no fact
//    or page containing that token), reasoning explaining it was missed by the verifier.
export function summarizeClaims(claims: ClaimVerification[]): { verified: number; needs_review: number; ungrounded: number };
export function blocksAutoApproval(claims: ClaimVerification[]): boolean; // true if any ungrounded
```

## apps/api

### `src/llm/` (owner: LLM agent)
- `types.ts` — **given** (do not edit).
- `pricing.ts` — USD per MTok table for claude-sonnet-5-5 ($2/$10, cache read $0.10, cache write 1.25×in), claude-opus-5-5 ($4/$20, cache read $0.20), claude-haiku-5-5 ($0.10/$0.50, cache read $0.01), plus an OpenAI/codex estimate row; `estimateTokens(text)` (~chars/4).
- `json.ts` — `extractJson(text: string): unknown` (strip ``` fences, find first balanced top-level JSON object/array), `zodToPromptSchema(schema)` (JSON Schema via `z.toJSONSchema` from zod v4 for prompt + CLI `--json-schema`).
- `anthropic.ts` — `AnthropicProvider` (SDK `@anthropic-ai/sdk`): system + cachedContext as system text blocks with `cache_control: { type: "ephemeral" }`; structured via `client.messages.parse` + `zodOutputFormat` from `@anthropic-ai/sdk/helpers/zod` (fallback to text+extractJson+Zod validate+repair); tier→model: fast=claude-haiku-5-5, standard=claude-sonnet-5-5, strong=claude-opus-5-5 (env overrides); cost from usage × pricing; typed SDK errors.
- `cli.ts` — `CliProvider` using `claude -p` (stdin prompt, `--output-format json --model <sonnet|opus|haiku> --max-turns 1 --tools "" --no-session-persistence --setting-sources ""`, `--system-prompt <system>` , env without `CLAUDECODE`); parse JSON `result`, `usage`, `total_cost_usd`, `duration_api_ms`, `modelUsage` keys (actual model id). Structured: append schema to prompt, extractJson + Zod; on failure re-ask once with the validation error. Concurrency limiter (default 4). Timeouts (default 600s) + kill. tier→model: fast=haiku, standard=sonnet, strong=opus.
- `engines.ts` — AEO `AnswerEngine`s: `ClaudeCliEngine` (model sonnet or haiku) and `CodexCliEngine` (`codex exec --skip-git-repo-check -c model_reasoning_effort=low -o <tmpfile> -`, prompt on stdin, answer read from tmpfile, parse model + token usage from stdout/stderr where available, else estimate) with fallback to Claude haiku persona on error (sets `fallbackFrom`, engine string records it). `AnthropicEngine` for when API key exists.
- `mock.ts` — `MockProvider` (deterministic, test-only: throws unless `process.env.NODE_ENV === "test"` or `VITEST` is set).
- `ledger.ts` — `DbLedgerSink` writing `llm_cost_ledger`; `MemoryLedgerSink` for tests.
- `index.ts` — `createLlmProvider({ ledger?, prefer? }): LlmProvider` — anthropic when `ANTHROPIC_API_KEY` set (or `LLM_PROVIDER=anthropic`), else cli; refuses mock outside tests. `createAnswerEngines(...)`: engine_a = Claude (sonnet), engine_b = Codex (GPT family) w/ haiku fallback.

### `src/crawler/` (owner: crawler agent)
- `sitemap.ts`, `fetcher.ts` (robots.txt respected, UA `MaintouchRefreshAgent/0.1 (+https://github.com/; content-refresh eval)`, 1 concurrent request, ≥750ms between requests, retries w/ backoff on 429/5xx, 20s timeout), `parse.ts` (`parsePage(html, url, siteOrigin): ParsedPage` using cheerio + turndown + gfm), `classify.ts` (`classifyPath(path): PageType`, `lockForPath(path)`, locked section detection), `crawl.ts` (`crawlSite(db, workspaceId, opts): Promise<CrawlReport>` selecting URLs, upserting `pages` + inserting `page_versions` on content change).
### `src/brand/` (owner: crawler agent)
- `extract.ts` — `extractBrandContext(db, llm, workspaceId): Promise<{ profileId, facts: number, rejectedNonVerbatim: number }>`: per-page fact extraction (LLM, structured), deterministic verbatim check of every `evidenceSnippet` against that page's markdown (`containsVerbatim`) — non-verbatim facts are dropped and counted; profile synthesis call; persist `brand_profiles` (version+1, previous inactive) + `brand_facts`.

### `src/aeo/`, `src/gsc/`, `src/prioritize/` (owner: signals agent)
### `src/refresh/`, `src/evals/` (owner: refresh agent)
### `src/scripts/m1-run.ts`, `src/scripts/verify-db.ts` (owner: lead)
