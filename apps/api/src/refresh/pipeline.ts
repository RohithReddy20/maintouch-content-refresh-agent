/**
 * Refresh pipeline: one function per persisted state. Each step loads what it needs from Postgres, does its work
 * inside `runStep` (attempt rows, retries, dead-letter), then persists its artifacts AND performs its forward
 * transition in a single transaction — so a crash leaves either nothing or both, and re-running a step replaces
 * its own previous artifacts (delete-then-insert) instead of duplicating them.
 *
 * `executeRefreshRun` simply loops `resumableNextStep(state)` → REFRESH_STEPS until the run rests: it parks at
 * `awaiting_approval` (only an explicit publish request moves it on), or ends published / failed. The pg-boss
 * workflow engine (src/worker/engine.ts) runs exactly one of these step functions per job instead.
 */
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import {
  blocksAutoApproval,
  checkInvariants,
  diffStats,
  extractMarkdownLinks,
  findCannibalization,
  isInternalUrl,
  newHeadingsIntroduced,
  normalizeUrl,
  revisionHash,
  summarizeClaims,
  type CannibalizationConflict,
  type ClaimVerification,
  type RefreshHunk,
  type RunState,
} from "@maintouch/shared";
import {
  brandFacts,
  claimVerifications,
  evalCases,
  evalRuns,
  llmCostLedger,
  pages,
  refreshHunks,
  runSteps,
  workspaces,
  type CmsAdapterType,
} from "../db/schema.js";
import type { LlmProvider } from "../llm/types.js";
import {
  hasEditableContent,
  invariantContextFor,
  loadActiveProfile,
  loadStepContext,
  lockedPathsFor,
  otherActiveRuns,
  type RefreshContext,
} from "./context.js";
import { checkRetiredClaim, citesRetiredFact } from "./retired.js";
import { lockForPath } from "../crawler/classify.js";
import { cooldownStartedAt, lastNoChangeAt } from "./cooldown.js";
import { draftHunks, summarizeDraftInputs, type StepMeta } from "./drafter.js";
import { GATE_MIN_DIMENSION, GATE_MIN_OVERALL, judgeRefresh } from "./judge.js";
import { PROMPT_VERSION, RUBRIC_VERSION } from "./prompts.js";
import {
  getRun,
  GuardViolationError,
  ledgerCostForRun,
  NonRetryableError,
  resumableNextStep,
  runStep,
  transition,
  type DbExecutor,
  type RefreshStepName,
} from "./state-machine.js";
import { verifyClaims } from "./verifier.js";

export interface PipelineDeps {
  /** Clock override (tests / reproducible runs). Also used as "today" in the drafting prompt. */
  now?: Date;
  /** Re-fetches one URL into `pages` when the snapshot is stale. */
  recrawl?: (url: string) => Promise<void>;
  /** Maximum snapshot age before the crawling step demands a recrawl (default 24h). */
  maxCrawlAgeHours?: number;
  log?: (message: string, data?: Record<string, unknown>) => void;
  /** runStep retry policy for every step (defaults: 3 attempts, 1000ms base backoff). */
  stepOptions?: { maxAttempts?: number; baseDelayMs?: number };
  /**
   * Publish implementation used by `publishStep` (default: publishRun from src/publish/service.ts). It must perform
   * `publishing → published` itself and be idempotent per idempotency key. Injected by tests / the engine.
   */
  publishRun?: PublishRunFn;
}

export type PublishRunFn = (db: DbExecutor, runId: string, opts: { adapterType: CmsAdapterType }) => Promise<unknown>;

export type RefreshStepFn = (db: DbExecutor, llm: LlmProvider, runId: string, deps: PipelineDeps) => Promise<void>;

export const DEFAULT_MAX_CRAWL_AGE_HOURS = 24;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const nowOf = (deps: PipelineDeps) => deps.now ?? new Date();
const logOf = (deps: PipelineDeps, runId: string) => (msg: string, data?: Record<string, unknown>) =>
  deps.log?.(`[refresh ${runId.slice(0, 8)}] ${msg}`, data);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

type HunkRow = typeof refreshHunks.$inferSelect;

async function loadPage(db: DbExecutor, pageId: string, workspaceId: string) {
  const [page] = await db.select({ ...getTableColumns(pages), lastNoChangeAt }).from(pages)
    .where(and(eq(pages.id, pageId), eq(pages.workspaceId, workspaceId)));
  if (!page) throw new NonRetryableError(`page ${pageId} not found`);
  return page;
}

export async function loadHunkRows(db: DbExecutor, runId: string): Promise<HunkRow[]> {
  return db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(refreshHunks.ordinal);
}

export function hunkFromRow(r: HunkRow): RefreshHunk {
  return {
    sectionHeading: r.sectionHeading,
    anchor: r.anchor,
    changeType: r.changeType,
    originalText: r.originalText,
    proposedText: r.proposedText,
    rationale: r.rationale,
    evidenceSignals: r.evidenceSignals,
    citedUrls: r.citedUrls,
    riskLevel: r.riskLevel,
  };
}

/** Keep the saved citations for review. Later model steps must not repeat inactive search queries. */
function hunksForStep(rows: HunkRow[], ctx: RefreshContext): RefreshHunk[] {
  const hunks = rows.map(hunkFromRow);
  if (ctx.gsc || (ctx.run.priorityBreakdown?.gscSource ?? ctx.workspace.gscMode) !== "live_oauth") return hunks;
  return hunks.map(hunk => ({ ...hunk, evidenceSignals: hunk.evidenceSignals.filter(signal => !/^\s*gsc:/i.test(signal)) }));
}

/** Hunks were drafted against run.baseContentHash; refuse to continue on a different page snapshot. */
function assertBaseSnapshot(ctx: RefreshContext): void {
  if (ctx.run.baseContentHash && ctx.run.baseContentHash !== ctx.page.contentHash) {
    throw new GuardViolationError([
      `page content changed since the run's crawl step (base ${ctx.run.baseContentHash.slice(0, 12)}…, now ${ctx.page.contentHash.slice(0, 12)}…) — re-queue the page`,
    ]);
  }
}

/** Step cost: ledger rows for this run_steps row when a ledger sink is wired, else the providers' reported usage. */
async function stepCost(db: DbExecutor, runStepId: string, usageCosts: number[]): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(${llmCostLedger.costUsd}), 0)` })
    .from(llmCostLedger)
    .where(eq(llmCostLedger.runStepId, runStepId));
  const ledger = Number(row?.total ?? 0);
  return ledger > 0 ? ledger : usageCosts.reduce((a, b) => a + b, 0);
}

/** Run total: llm_cost_ledger sum when present, else sum of finished run_steps costs plus the in-flight step. */
async function runTotalCost(db: DbExecutor, runId: string, inFlightCost: number): Promise<number> {
  const ledger = await ledgerCostForRun(db, runId);
  if (ledger > 0) return ledger;
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(${runSteps.costUsd}), 0)` })
    .from(runSteps)
    .where(eq(runSteps.refreshRunId, runId));
  return Number(row?.total ?? 0) + inFlightCost;
}

export interface NewLinkAudit {
  hunkIndex: number;
  href: string;
  internal: boolean;
  /** For internal links: whether the target is a crawled page. */
  crawled: boolean | null;
}

/** Links a hunk ADDS (present in proposedText, absent from originalText), classified internal/external + crawled. */
export function auditNewLinks(ctx: Pick<RefreshContext, "siteOrigin" | "pageTextByUrl" | "page">, hunks: RefreshHunk[]): NewLinkAudit[] {
  const crawled = new Set(
    Object.keys(ctx.pageTextByUrl).map((u) => normalizeUrl(u, ctx.siteOrigin) ?? u),
  );
  const out: NewLinkAudit[] = [];
  hunks.forEach((h, hunkIndex) => {
    const norm = (href: string) => normalizeUrl(href, ctx.page.url);
    const before = new Set(extractMarkdownLinks(h.originalText).map((l) => norm(l.href)));
    for (const link of extractMarkdownLinks(h.proposedText)) {
      const href = norm(link.href);
      if (!href || before.has(href)) continue;
      const internal = isInternalUrl(href, ctx.siteOrigin);
      out.push({ hunkIndex, href, internal, crawled: internal ? crawled.has(href) : null });
    }
  });
  return out;
}

function linkAuditNotes(audit: NewLinkAudit[]): string[] {
  // Positive confirmations matter too: round-1 judge flagged a valid internal link as "unverified" because it
  // had no way to know the target was a real crawled page.
  return audit
    .filter((a) => a.internal)
    .map((a) =>
      a.crawled
        ? `hunk ${a.hunkIndex} adds an internal link to ${a.href} — VERIFIED: this URL is a crawled, live page on the site`
        : `hunk ${a.hunkIndex} adds an internal link to ${a.href}, which is NOT a crawled page (possible dead/invented URL)`,
    );
}

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return out;
}

/* ------------------------------------------------------------------ */
/* Steps                                                               */
/* ------------------------------------------------------------------ */

/** queued → crawling (no work; the run lock was taken at creation). */
export const startRun: RefreshStepFn = async (db, _llm, runId, deps) => {
  await transition(db, runId, "queued", "crawling");
  logOf(deps, runId)("started");
};

/** crawling: confirm the snapshot is fresh (else recrawl), record baseContentHash → prioritizing. */
export const crawlStep: RefreshStepFn = async (db, _llm, runId, deps) => {
  const maxAge = deps.maxCrawlAgeHours ?? DEFAULT_MAX_CRAWL_AGE_HOURS;
  const output = await runStep(
    db,
    runId,
    "crawling",
    async () => {
      const run = await getRun(db, runId);
      let page = await loadPage(db, run.pageId, run.workspaceId);
      const now = nowOf(deps);
      const ageHours = (now.getTime() - page.lastCrawledAt.getTime()) / HOUR_MS;
      let recrawled = false;
      if (page.latestFetchFailure || page.httpStatus >= 400 || ageHours > maxAge) {
        if (!deps.recrawl) {
          throw new GuardViolationError([
            page.latestFetchFailure || page.httpStatus >= 400 ? "The latest scan failed. Scan this page again." :
            `page snapshot is ${ageHours.toFixed(1)}h old (max ${maxAge}h) and no recrawl function was provided`,
          ]);
        }
        await deps.recrawl(page.url);
        recrawled = true;
        page = await loadPage(db, run.pageId, run.workspaceId);
        const after = (nowOf(deps).getTime() - page.lastCrawledAt.getTime()) / HOUR_MS;
        if (after > maxAge) throw new Error(`page snapshot still ${after.toFixed(1)}h old after recrawl of ${page.url}`);
      }
      const problems: string[] = [];
      if (page.latestFetchFailure) problems.push("The latest scan failed. Scan this page again.");
      if (page.httpStatus >= 400) problems.push(`page returned HTTP ${page.httpStatus} at last crawl`);
      if (page.sections.length === 0) problems.push("page has no parsed sections to refresh");
      if (problems.length) throw new GuardViolationError(problems);

      await transition(db, runId, "crawling", "prioritizing", { baseContentHash: page.contentHash });
      return {
        output: {
          pageUrl: page.url,
          lastCrawledAt: page.lastCrawledAt.toISOString(),
          snapshotAgeHours: Math.round(ageHours * 100) / 100,
          maxCrawlAgeHours: maxAge,
          recrawled,
          baseContentHash: page.contentHash,
          sections: page.sections.length,
          wordCount: page.wordCount,
        },
        costUsd: 0,
      };
    },
    { ...deps.stepOptions, input: { maxCrawlAgeHours: maxAge } },
  );
  logOf(deps, runId)("crawl snapshot ok", output);
};

/**
 * prioritizing: record the persisted priority breakdown + re-check guards (lock, cooldown, run lock) → drafting.
 * `run.cooldownOverride` (an explicit manual override) skips ONLY the cooldown guard — locks, run lock, other
 * exclusions and the snapshot check still apply — and is recorded as `cooldownOverridden` in the step output.
 */
export const prioritizeStep: RefreshStepFn = async (db, _llm, runId, deps) => {
  const output = await runStep(
    db,
    runId,
    "prioritizing",
    async () => {
      const run = await getRun(db, runId);
      const page = await loadPage(db, run.pageId, run.workspaceId);
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
      if (!workspace) throw new NonRetryableError(`workspace ${run.workspaceId} not found`);
      const profile = await loadActiveProfile(db, run.workspaceId, run.brandProfileId);
      const now = nowOf(deps);

      const violations: string[] = [];
      const lockedPaths = lockedPathsFor(profile?.profile ?? null);
      if (!hasEditableContent(page, profile?.profile ?? null)) violations.push("page has no editable content");
      const automatic = lockForPath(page.path);
      if (automatic.locked && !page.locked) violations.push(automatic.lockReason ?? "page is locked");
      if (page.locked) violations.push(`page is locked (${page.lockReason ?? "no reason recorded"})`);
      if (lockedPaths.includes(page.path)) violations.push(`page path ${page.path} is a locked path`);

      const daysSincePublish = page.lastPublishedAt ? (now.getTime() - page.lastPublishedAt.getTime()) / DAY_MS : null;
      const since = cooldownStartedAt(page.lastPublishedAt, page.lastNoChangeAt);
      const cooldownActive = since !== null && now.getTime() - since.getTime() < workspace.cooldownDays * DAY_MS;
      const cooldownOverridden = cooldownActive && run.cooldownOverride;
      if (cooldownActive && !cooldownOverridden) {
        const activity = since === page.lastPublishedAt ? "published" : "assessed as needing no changes";
        const days = (now.getTime() - since!.getTime()) / DAY_MS;
        violations.push(`cooldown: last ${activity} ${days.toFixed(1)} days ago (< ${workspace.cooldownDays}-day cooldown)`);
      }

      const others = await otherActiveRuns(db, page.id, runId);
      if (others.length) {
        violations.push(`run lock: other non-terminal run(s) for this page: ${others.map((o) => `${o.id} (${o.state})`).join(", ")}`);
      }
      const breakdown = run.priorityBreakdown;
      if (breakdown?.excluded) {
        // An overridden cooldown must not come back in through the prioritizer's own `cooldown_until:` exclusion.
        const reasons = run.cooldownOverride
          ? breakdown.exclusionReasons.filter((r) => !r.startsWith("cooldown_until:"))
          : breakdown.exclusionReasons;
        const onlyCooldown = run.cooldownOverride && breakdown.exclusionReasons.length > 0 && reasons.length === 0;
        if (!onlyCooldown) violations.push(`prioritizer excluded this page: ${reasons.join("; ") || "(no reason)"}`);
      }
      if (run.baseContentHash && run.baseContentHash !== page.contentHash) {
        violations.push("page content changed between the crawl step and prioritization");
      }
      if (violations.length) throw new GuardViolationError(violations);

      // Pin the brand profile for the rest of the run so drafting/verifying/judging use the same version.
      await transition(db, runId, "prioritizing", "drafting", { brandProfileId: run.brandProfileId ?? profile?.id ?? null });
      return {
        output: {
          priorityScore: run.priorityScore,
          priorityBreakdown: breakdown,
          brandProfileId: run.brandProfileId ?? profile?.id ?? null,
          cooldownOverridden,
          guards: {
            pageLocked: page.locked,
            lockedPath: lockedPaths.includes(page.path),
            cooldownDays: workspace.cooldownDays,
            daysSincePublish,
            lastNoChangeAt: page.lastNoChangeAt?.toISOString() ?? null,
            cooldownActive,
            cooldownOverride: run.cooldownOverride,
            runLockHeld: others.length === 0,
            excluded: breakdown?.excluded ?? false,
          },
        },
        costUsd: 0,
      };
    },
    deps.stepOptions,
  );
  logOf(deps, runId)("guards passed", { priorityScore: output.priorityScore, cooldownOverridden: output.cooldownOverridden });
};

/** drafting: hunks (+1 repair pass), invariants, cannibalization → persist refresh_hunks → verifying_claims. */
export const draftStep: RefreshStepFn = async (db, llm, runId, deps) => {
  const output = await runStep(
    db,
    runId,
    "drafting",
    async ({ runStepId }) => {
      const ctx = await loadStepContext(db, runId);
      assertBaseSnapshot(ctx);
      const meta: StepMeta = { workspaceId: ctx.run.workspaceId, refreshRunId: runId, runStepId };
      const result = await draftHunks(llm, ctx, meta, { now: nowOf(deps) });
      const hunks = result.draft.hunks;
      const report = result.finalReport;
      const targetQueries = result.draft.targetQueries;
      const noChangeReason = result.draft.noChangeReason ?? null;
      const costUsd = await stepCost(db, runStepId, [result.llm.usage.costUsd, result.repair.llm?.usage.costUsd ?? 0]);

      // Per-hunk conflicts come only from headings that hunk introduces; target-query conflicts are a
      // run-level signal (round-1 eval showed attaching them to every hunk inflated conflict counts 24/24).
      const cannibalization: CannibalizationConflict[][] = hunks.map((h) =>
        findCannibalization(newHeadingsIntroduced(h.originalText, h.proposedText), ctx.page.url, ctx.corpus),
      );
      const targetQueryConflicts = findCannibalization(targetQueries, ctx.page.url, ctx.corpus);
      const linkAudit = auditNewLinks(ctx, hunks);
      const revHash = revisionHash(hunks);

      const rows = hunks.map((h, i) => ({
        refreshRunId: runId,
        pageId: ctx.page.id,
        ordinal: i,
        ...h,
        invariantsPassed: report.hunkPassed[i] ?? false,
        invariantViolations: report.checks.filter((c) => !c.passed && c.offendingHunks.includes(i)).map((c) => c.id),
        cannibalization: cannibalization[i] ?? [],
      }));

      await db.transaction(async (tx) => {
        await tx.delete(refreshHunks).where(eq(refreshHunks.refreshRunId, runId));
        const model = { draftModel: result.llm.model, llmProvider: llm.name };
        if (noChangeReason && !rows.length) {
          await transition(tx, runId, "drafting", "no_changes", {
            ...model, noChangeReason, totalCostUsd: await runTotalCost(tx, runId, costUsd),
          });
        } else {
          await tx.insert(refreshHunks).values(rows);
          await transition(tx, runId, "drafting", "verifying_claims", { ...model, revisionHash: revHash });
        }
      });

      const conflicts = cannibalization.flat();
      const uniqueConflicts = [
        ...new Map(conflicts.map((c) => [`${c.candidate}|${c.competingUrl}`, c])).values(),
      ];
      return {
        output: {
          promptVersion: PROMPT_VERSION,
          inputs: summarizeDraftInputs(ctx),
          summary: result.draft.summary,
          noChangeReason,
          targetQueries,
          hunkCount: hunks.length,
          initialHunkCount: result.initialDraft.hunks.length,
          changeTypes: countBy(hunks, (h) => h.changeType),
          riskLevels: countBy(hunks, (h) => h.riskLevel),
          anchorsTouched: [...new Set(hunks.map((h) => h.anchor))],
          diffStats: diffStats(ctx.page.sections, hunks),
          initialInvariantReport: result.initialReport,
          finalInvariantReport: report,
          initialLocateErrors: result.initialLocateErrors,
          finalLocateErrors: result.finalLocateErrors,
          repair: result.repair,
          cannibalization: {
            hunksWithConflicts: cannibalization.filter((c) => c.length > 0).length,
            conflicts: uniqueConflicts,
            targetQueryConflicts,
          },
          linkAudit,
          revisionHash: noChangeReason ? null : revHash,
          llm: { draft: result.llm, repair: result.repair.llm },
        },
        costUsd,
      };
    },
    deps.stepOptions,
  );
  logOf(deps, runId)(output.noChangeReason ? "no edit proposed" : "drafted", {
    hunks: output.hunkCount,
    initialPassed: output.initialInvariantReport.passed,
    finalPassed: output.finalInvariantReport.passed,
    repaired: output.repair.replaced.length,
  });
};

/** verifying_claims: claim verifier + deterministic gate → persist claim_verifications → evaluating. */
export const verifyClaimsStep: RefreshStepFn = async (db, llm, runId, deps) => {
  const output = await runStep(
    db,
    runId,
    "verifying_claims",
    async ({ runStepId }) => {
      const ctx = await loadStepContext(db, runId);
      assertBaseSnapshot(ctx);
      const hunkRows = await loadHunkRows(db, runId);
      if (hunkRows.length === 0) throw new NonRetryableError(`run ${runId} has no persisted hunks to verify`);
      const hunks = hunksForStep(hunkRows, ctx);
      const meta: StepMeta = { workspaceId: ctx.run.workspaceId, refreshRunId: runId, runStepId };
      const result = await verifyClaims(llm, ctx, hunks, meta);

      // factId is persisted only when it names a real brand_facts row.
      const candidateIds = [...new Set(result.claims.map((c) => c.factId).filter((id): id is string => !!id && UUID_RE.test(id)))];
      const existing = new Set(
        candidateIds.length
          ? (await db.select({ id: brandFacts.id }).from(brandFacts).where(inArray(brandFacts.id, candidateIds))).map((r) => r.id)
          : [],
      );
      const rows = result.claims.flatMap((c) => {
        const hunk = hunkRows[c.hunkIndex];
        if (!hunk) return [];
        return [
          {
            refreshRunId: runId,
            hunkId: hunk.id,
            claim: c.claim,
            claimType: c.claimType,
            status: c.status,
            factId: c.factId && existing.has(c.factId) ? c.factId : null,
            sourceUrl: c.sourceUrl,
            evidenceSnippet: c.evidenceSnippet,
            evidenceVerbatim: c.evidenceVerbatim,
            downgradedFrom: c.downgradedFrom,
            origin: c.origin,
            reasoning: c.reasoning,
            verifierModel: result.llm.model,
          },
        ];
      });

      await db.transaction(async (tx) => {
        await tx.delete(claimVerifications).where(eq(claimVerifications.refreshRunId, runId));
        if (rows.length) await tx.insert(claimVerifications).values(rows);
        await transition(tx, runId, "verifying_claims", "evaluating");
      });

      return {
        output: {
          promptVersion: PROMPT_VERSION,
          summary: summarizeClaims(result.claims),
          byOrigin: countBy(result.claims, (c) => c.origin),
          byType: countBy(result.claims, (c) => c.claimType),
          downgrades: result.claims.filter((c) => c.downgradedFrom !== null).length,
          llmClaimCount: result.llmClaimCount,
          finalClaimCount: result.claims.length,
          persistedClaimCount: rows.length,
          deterministicTokens: result.tokens.length,
          uncrawledCitedUrls: result.uncrawledCitedUrls,
          blocksAutoApproval: blocksAutoApproval(result.claims),
          llm: result.llm,
        },
        costUsd: await stepCost(db, runStepId, [result.llm.usage.costUsd]),
      };
    },
    deps.stepOptions,
  );
  logOf(deps, runId)("claims verified", output.summary);
};

/** evaluating: LLM judge + deterministic gate → persist eval_runs (+ golden eval_case) → awaiting_approval. */
export const evaluateStep: RefreshStepFn = async (db, llm, runId, deps) => {
  const output = await runStep(
    db,
    runId,
    "evaluating",
    async ({ runStepId }) => {
      const ctx = await loadStepContext(db, runId);
      assertBaseSnapshot(ctx);
      const hunkRows = await loadHunkRows(db, runId);
      if (hunkRows.length === 0) throw new NonRetryableError(`run ${runId} has no persisted hunks to evaluate`);
      const hunks = hunksForStep(hunkRows, ctx);
      const indexByHunkId = new Map(hunkRows.map((h, i) => [h.id, i]));
      const claimRows = await db.select().from(claimVerifications).where(eq(claimVerifications.refreshRunId, runId));
      const retired = new Set(ctx.profile.retiredFactIds);
      const retiredDraft = hunks.some(h => citesRetiredFact(h.evidenceSignals, retired));
      const claims: ClaimVerification[] = claimRows.flatMap((c) => {
        const hunkIndex = indexByHunkId.get(c.hunkId);
        if (hunkIndex === undefined) return [];
        return [
          checkRetiredClaim({
            hunkIndex,
            claim: c.claim,
            claimType: c.claimType,
            status: c.status,
            factId: c.factId,
            sourceUrl: c.sourceUrl,
            evidenceSnippet: c.evidenceSnippet,
            reasoning: c.reasoning,
            evidenceVerbatim: c.evidenceVerbatim,
            downgradedFrom: c.downgradedFrom,
            origin: c.origin,
          }, retired),
        ];
      });

      // Deterministic checks are pure functions of the persisted hunks + page snapshot: recompute, don't trust caches.
      const report = checkInvariants(invariantContextFor(ctx, hunks));
      const linkAudit = auditNewLinks(ctx, hunks);
      const meta: StepMeta = { workspaceId: ctx.run.workspaceId, refreshRunId: runId, runStepId };
      const judged = await judgeRefresh(llm, ctx, hunks, report, claims, meta, {
        cannibalization: hunkRows.map((h) => h.cannibalization),
        extraChecks: [...linkAuditNotes(linkAudit), ...(retiredDraft ? ["A draft cites a retired fact. Require review."] : [])],
      });
      const ev = judged.eval;
      const claimSummary = summarizeClaims(claims);
      const autoApprovable = !retiredDraft && ev.passed && !blocksAutoApproval(claims)
        && judged.missingVerdicts.length === 0 && ev.judge.hunkVerdicts.every((v) => v.verdict === "accept");
      const judgeCost = await stepCost(db, runStepId, [judged.llm.usage.costUsd]);

      const ids = await db.transaction(async (tx) => {
        await tx.delete(evalRuns).where(eq(evalRuns.refreshRunId, runId));
        await tx.delete(evalCases).where(and(eq(evalCases.refreshRunId, runId), eq(evalCases.source, "m1_golden")));
        let evalCaseId: string | null = null;
        if (ctx.run.trigger === "m1_eval") {
          const [evalCase] = await tx
            .insert(evalCases)
            .values({
              workspaceId: ctx.run.workspaceId,
              pageId: ctx.page.id,
              refreshRunId: runId,
              kind: "golden",
              source: "m1_golden",
              name: `golden:${ctx.page.path}`,
              input: {
                pageUrl: ctx.page.url,
                baseContentHash: ctx.run.baseContentHash ?? ctx.page.contentHash,
                sectionsTouched: [...new Set(hunks.map((h) => h.anchor))],
                hunkCount: hunks.length,
                revisionHash: ctx.run.revisionHash,
                promptVersion: PROMPT_VERSION,
              },
              expectation: {
                invariantsMustPass: true,
                maxUngroundedClaims: 0,
                minOverallScore: GATE_MIN_OVERALL,
                minDimensionScore: GATE_MIN_DIMENSION,
                rubricVersion: RUBRIC_VERSION,
              },
            })
            .returning({ id: evalCases.id });
          evalCaseId = evalCase?.id ?? null;
        }
        const [evalRun] = await tx
          .insert(evalRuns)
          .values({
            workspaceId: ctx.run.workspaceId,
            refreshRunId: runId,
            evalCaseId,
            judgeModel: judged.llm.model,
            rubricVersion: RUBRIC_VERSION,
            judge: ev.judge,
            overallScore: ev.overallScore,
            deterministicPassed: ev.deterministicPassed,
            invariantReport: report,
            claimSummary,
            passed: ev.passed,
            gateReasons: ev.gateReasons,
            costUsd: judgeCost,
          })
          .returning({ id: evalRuns.id });
        const totalCostUsd = await runTotalCost(tx, runId, judgeCost);
        await transition(tx, runId, "evaluating", "awaiting_approval", { autoApprovable, totalCostUsd });
        return { evalCaseId, evalRunId: evalRun?.id ?? null, totalCostUsd };
      });

      return {
        output: {
          rubricVersion: RUBRIC_VERSION,
          ...ids,
          overallScore: ev.overallScore,
          scores: Object.fromEntries(ev.judge.scores.map((s) => [s.dimension, s.score])),
          passed: ev.passed,
          gateReasons: ev.gateReasons,
          deterministicPassed: ev.deterministicPassed,
          claimSummary,
          autoApprovable,
          verdicts: countBy(ev.judge.hunkVerdicts, (v) => v.verdict),
          failureModes: ev.judge.failureModes,
          missingVerdicts: judged.missingVerdicts,
          droppedVerdicts: judged.droppedVerdicts,
          linkAudit,
          judgeModel: judged.llm.model,
          draftModel: ctx.run.draftModel,
          judgeSameModelAsDrafter: ctx.run.draftModel !== null && ctx.run.draftModel === judged.llm.model,
          llm: judged.llm,
        },
        costUsd: judgeCost,
      };
    },
    deps.stepOptions,
  );
  logOf(deps, runId)("evaluated", {
    overallScore: output.overallScore,
    passed: output.passed,
    autoApprovable: output.autoApprovable,
  });
};

/**
 * The real publish service, loaded lazily: src/publish/service.ts depends on this module's helpers, so a static
 * import would create an import cycle (and make every pipeline consumer load the CMS adapters).
 */
async function defaultPublishRun(): Promise<PublishRunFn> {
  const { publishRun } = await import("../publish/service.js");
  return publishRun;
}

/**
 * publishing: hand the approved revision to the CMS adapter chosen when the run entered `publishing`
 * (`run.publishAdapter`, else the workspace default). `publishRun` performs `publishing → published` itself, in its
 * own transaction, and is idempotent per `runId + revisionHash + adapterType` — so runStep's in-process retries and
 * a crash-resumed job can never double-publish.
 */
export const publishStep: RefreshStepFn = async (db, _llm, runId, deps) => {
  const output = await runStep(
    db,
    runId,
    "publishing",
    async () => {
      const run = await getRun(db, runId);
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
      if (!workspace) throw new NonRetryableError(`workspace ${run.workspaceId} not found`);
      const adapterType = run.publishAdapter ?? workspace.cmsAdapter;
      const publish = deps.publishRun ?? (await defaultPublishRun());
      const outcome = await publish(db, runId, { adapterType });
      return { output: { adapterType, outcome }, costUsd: 0 };
    },
    deps.stepOptions,
  );
  logOf(deps, runId)("published", { adapterType: output.adapterType });
};

/**
 * State → step function (every non-resting state has one). `awaiting_approval` and the terminal states have none:
 * `resumableNextStep` returns null for them.
 */
export const REFRESH_STEPS: Record<RefreshStepName, RefreshStepFn> = {
  startRun,
  crawlStep,
  prioritizeStep,
  draftStep,
  verifyClaimsStep,
  evaluateStep,
  publishStep,
};

/* ------------------------------------------------------------------ */
/* Driver                                                              */
/* ------------------------------------------------------------------ */

export interface ExecuteResult {
  state: RunState;
  error: string | null;
}

/**
 * In-process driver: advances a run from whatever state is persisted until it rests — `awaiting_approval` (the
 * human gate), `published`, `rejected` or `failed`. A run already in `publishing` is driven to `published`.
 * A step that dead-letters leaves the run `failed`; that is returned (not thrown). Lost optimistic-concurrency
 * races and infrastructure errors are rethrown. Production runs go through the pg-boss engine instead.
 */
export async function executeRefreshRun(
  db: DbExecutor,
  llm: LlmProvider,
  runId: string,
  deps: PipelineDeps = {},
): Promise<ExecuteResult> {
  const log = logOf(deps, runId);
  for (let i = 0; i < 16; i++) {
    const run = await getRun(db, runId);
    const next = resumableNextStep(run.state);
    const fn = next ? REFRESH_STEPS[next] : null;
    if (!fn) {
      log(`stopped at "${run.state}"`);
      return { state: run.state, error: run.error };
    }
    try {
      await fn(db, llm, runId, deps);
    } catch (err) {
      const after = await getRun(db, runId);
      if (after.state === "failed") {
        log(`failed: ${after.error ?? String(err)}`);
        return { state: "failed", error: after.error };
      }
      throw err;
    }
  }
  throw new Error(`executeRefreshRun(${runId}): exceeded step limit without reaching a resting state`);
}
