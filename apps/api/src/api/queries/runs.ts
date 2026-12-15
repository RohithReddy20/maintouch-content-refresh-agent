/**
 * Approval Inbox reads: run list (one round-trip per aggregate, no N+1) and the full run detail the inbox renders
 * (hunks + claims + judge verdicts + per-hunk/section and page diffs + gate eligibility + timeline + publications).
 *
 * Deliberately does not import refresh/pipeline.ts (being rewritten by the workflow engine): the hunk-row mapping is
 * a 10-line copy of `hunkFromRow`, and the new-link audit is read back from the drafting step's persisted output
 * (`linkAudit`, produced by `auditNewLinks`) instead of recomputing it over every crawled page.
 */
import { and, asc, desc, eq, getTableColumns, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import pLimit from "p-limit";
import {
  applyHunks,
  DraftInputsSchema,
  evidenceContext,
  type EvidenceContext,
  InvariantReportSchema,
  renderSectionsMarkdown,
  summarizeClaims,
  unifiedDiff,
  type CannibalizationConflict,
  type ClaimStatus,
  type InvariantReport,
  type JudgeOutput,
  type LocateError,
  type PageSection,
  type RefreshHunk,
  type RunState,
} from "@maintouch/shared";
import { findOfferCopyContradictions } from "../../health/site-findings.js";
import type { Db } from "../../db/client.js";
import {
  brandFacts,
  claimVerifications,
  cmsPublications,
  evalRuns,
  llmCostLedger,
  pages,
  pageVersions,
  refreshHunks,
  refreshRuns,
  runSteps,
  workspaces,
} from "../../db/schema.js";
import { lastNoChangeAt } from "../../refresh/cooldown.js";
import { loadGscSummary } from "../../refresh/context.js";
import { searchIsCurrent } from "../../gsc/windows.js";
import { notFound } from "../errors.js";
import { ACTIVE_RUN_STATES } from "../../prioritize/prioritize.js";
import { GATE_POLICY, liveEligibility, reviewWarnings, type ApprovalEligibility, type JudgeVerdict } from "../gate.js";
import { cooldownStatus, iso, likeEscape, usd, windowTotal } from "../serialize.js";
import { requireWorkspace } from "./workspaces.js";

type HunkRow = typeof refreshHunks.$inferSelect;
type RunTrigger = (typeof refreshRuns.$inferSelect)["trigger"];

const emptyClaimSummary = (): Record<ClaimStatus, number> => ({ verified: 0, needs_review: 0, ungrounded: 0 });

function hunkOf(r: HunkRow, useEdited = false): RefreshHunk {
  return {
    sectionHeading: r.sectionHeading,
    anchor: r.anchor,
    changeType: r.changeType,
    originalText: r.originalText,
    proposedText: useEdited && r.editedText !== null ? r.editedText : r.proposedText,
    rationale: r.rationale,
    evidenceSignals: r.evidenceSignals,
    citedUrls: r.citedUrls,
    riskLevel: r.riskLevel,
  };
}

function verdictFor(judge: JudgeOutput | null | undefined, hunkIndex: number) {
  const v = judge?.hunkVerdicts.find((h) => h.hunkIndex === hunkIndex);
  return v ? { verdict: v.verdict as JudgeVerdict, reasonCode: v.reasonCode, note: v.note } : null;
}

/* ------------------------------------------------------------------ */
/* Run list (Approval Inbox)                                           */
/* ------------------------------------------------------------------ */

export interface RunListQuery {
  q?: string;
  ids?: string[];
  state?: RunState[];
  trigger?: RunTrigger;
  pageId?: string;
  limit: number;
  offset: number;
}

export async function listRuns(db: Db, workspaceId: string, q: RunListQuery) {
  await requireWorkspace(db, workspaceId);
  const conds: SQL[] = [eq(refreshRuns.workspaceId, workspaceId)];
  if (q.ids) conds.push(inArray(refreshRuns.id, q.ids));
  if (q.state?.length) conds.push(inArray(refreshRuns.state, q.state));
  if (q.trigger) conds.push(eq(refreshRuns.trigger, q.trigger));
  if (q.pageId) conds.push(eq(refreshRuns.pageId, q.pageId));
  if (q.q) {
    const pattern = `%${likeEscape(q.q)}%`;
    conds.push(or(ilike(pages.title, pattern), ilike(pages.path, pattern))!);
  }
  const pageJoin = and(eq(pages.id, refreshRuns.pageId), eq(pages.workspaceId, workspaceId));

  const rows = await db
    .select({
      id: refreshRuns.id,
      state: refreshRuns.state,
      trigger: refreshRuns.trigger,
      priorityScore: refreshRuns.priorityScore,
      autoApprovable: refreshRuns.autoApprovable,
      cooldownOverride: refreshRuns.cooldownOverride,
      totalCostUsd: refreshRuns.totalCostUsd,
      error: refreshRuns.error,
      reviewNote: refreshRuns.reviewNote,
      noChangeReason: refreshRuns.noChangeReason,
      reviewedAt: refreshRuns.reviewedAt,
      startedAt: refreshRuns.startedAt,
      completedAt: refreshRuns.completedAt,
      createdAt: refreshRuns.createdAt,
      updatedAt: refreshRuns.updatedAt,
      pageId: pages.id,
      pageUrl: pages.url,
      pagePath: pages.path,
      pageTitle: pages.title,
      total: sql<number>`count(*) over()::int`,
    })
    .from(refreshRuns)
    .innerJoin(pages, pageJoin)
    .where(and(...conds))
    .orderBy(desc(refreshRuns.createdAt), asc(refreshRuns.id))
    .limit(q.limit)
    .offset(q.offset);

  const ids = rows.map((r) => r.id);
  const [hunks, claims, evals, costs, deliveries] = ids.length
    ? await Promise.all([
        db
          .select({
            id: refreshHunks.id,
            runId: refreshHunks.refreshRunId,
            ordinal: refreshHunks.ordinal,
            reviewStatus: refreshHunks.reviewStatus,
            editedText: refreshHunks.editedText,
            invariantsPassed: refreshHunks.invariantsPassed,
            invariantViolations: refreshHunks.invariantViolations,
          })
          .from(refreshHunks)
          .where(inArray(refreshHunks.refreshRunId, ids))
          .orderBy(asc(refreshHunks.refreshRunId), asc(refreshHunks.ordinal)),
        db
          .select({ runId: claimVerifications.refreshRunId, hunkId: claimVerifications.hunkId, status: claimVerifications.status })
          .from(claimVerifications)
          .where(inArray(claimVerifications.refreshRunId, ids)),
        db
          .selectDistinctOn([evalRuns.refreshRunId], {
            id: evalRuns.id,
            runId: evalRuns.refreshRunId,
            overallScore: evalRuns.overallScore,
            passed: evalRuns.passed,
            gateReasons: evalRuns.gateReasons,
            judge: evalRuns.judge,
            createdAt: evalRuns.createdAt,
          })
          .from(evalRuns)
          .where(inArray(evalRuns.refreshRunId, ids))
          .orderBy(evalRuns.refreshRunId, desc(evalRuns.createdAt)),
        db
          .select({
            runId: llmCostLedger.refreshRunId,
            costUsd: sql<number>`coalesce(sum(${llmCostLedger.costUsd}), 0)::float8`,
            estimate: sql<boolean>`bool_or(${llmCostLedger.costIsEstimate})`,
          })
          .from(llmCostLedger)
          .where(inArray(llmCostLedger.refreshRunId, ids))
          .groupBy(llmCostLedger.refreshRunId),
        db.selectDistinctOn([cmsPublications.refreshRunId], {
          runId: cmsPublications.refreshRunId,
          status: cmsPublications.status,
          adapterType: cmsPublications.adapterType,
          mode: sql<string | null>`${cmsPublications.payload}->>'mode'`,
          action: sql<string | null>`${cmsPublications.payload}->'rollback'->>'action'`,
        }).from(cmsPublications).where(inArray(cmsPublications.refreshRunId, ids))
          .orderBy(cmsPublications.refreshRunId, desc(cmsPublications.createdAt)),
      ])
    : [[], [], [], [], []];

  const lastDelivery = new Map(deliveries.map(({ runId, status, adapterType, mode, action }) =>
    [runId, { status, adapterType, payload: { mode, rollback: { action } } }] as const));

  const hunksByRun = new Map<string, typeof hunks>();
  for (const h of hunks) hunksByRun.set(h.runId, [...(hunksByRun.get(h.runId) ?? []), h]);
  const claimsByRun = new Map<string, Record<ClaimStatus, number>>();
  const editedIds = new Set(hunks.filter((h) => h.editedText !== null).map((h) => h.id));
  for (const c of claims) {
    if (editedIds.has(c.hunkId)) continue;
    const s = claimsByRun.get(c.runId) ?? emptyClaimSummary();
    s[c.status]++;
    claimsByRun.set(c.runId, s);
  }
  const evalByRun = new Map(evals.map((e) => [e.runId, e]));
  const costByRun = new Map(costs.map((c) => [c.runId, c]));

  // Inbox badge = D's shared gate (live invariant re-check), the same function bulkApprove uses. Only meaningful
  // while a run is at the gate, so it is computed for awaiting_approval runs only (~25 ms each, 4 at a time).
  const limit = pLimit(4);
  const eligibleByRun = new Map<string, number>(
    await Promise.all(
      rows
        .filter((r) => r.state === "awaiting_approval")
        .map((r) =>
          limit(async () => {
            const runHunkIds = (hunksByRun.get(r.id) ?? []).map((h) => h.id);
            const { byHunkId, checkedClaims } = await liveEligibility(db, r.id, runHunkIds);
            if (checkedClaims) claimsByRun.set(r.id, summarizeClaims([...checkedClaims.values()].flat()));
            return [r.id, runHunkIds.filter((id) => byHunkId.get(id)?.eligible === true).length] as const;
          }),
        ),
    ),
  );

  const items = rows.map(({ total: _t, pageId, pageUrl, pagePath, pageTitle, ...r }) => {
    const runHunks = hunksByRun.get(r.id) ?? [];
    const ev = runHunks.some((h) => editedIds.has(h.id)) ? null : evalByRun.get(r.id);
    const byStatus = { pending: 0, approved: 0, rejected: 0, edited: 0 };
    let judgeRejects = 0;
    runHunks.forEach((h, idx) => {
      byStatus[h.reviewStatus]++;
      if (verdictFor(ev?.judge, idx)?.verdict === "reject") judgeRejects++;
    });
    const cost = costByRun.get(r.id);
    return {
      ...r,
      delivery: lastDelivery.get(r.id) ?? null,
      autoApprovable: r.state === "awaiting_approval" && eligibleByRun.get(r.id) !== runHunks.length ? false : r.autoApprovable,
      reviewedAt: iso(r.reviewedAt),
      startedAt: iso(r.startedAt),
      completedAt: iso(r.completedAt),
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
      page: { id: pageId, url: pageUrl, path: pagePath, title: pageTitle },
      hunks: {
        total: runHunks.length,
        ...byStatus,
        invariantFailures: runHunks.filter((h) => !h.invariantsPassed).length,
        /** Clean-approvable hunks per the shared gate; null when the run is not awaiting approval. */
        approvalEligible: eligibleByRun.get(r.id) ?? null,
        judgeRejects,
      },
      claims: claimsByRun.get(r.id) ?? emptyClaimSummary(),
      eval: ev ? { id: ev.id, overallScore: ev.overallScore, passed: ev.passed, gateReasons: ev.gateReasons } : null,
      costUsd: usd(cost && cost.costUsd > 0 ? cost.costUsd : r.totalCostUsd),
      costIsEstimate: cost?.estimate ?? false,
    };
  });
  const total = await windowTotal(rows, q.offset, async () => {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(refreshRuns).innerJoin(pages, pageJoin).where(and(...conds));
    return r?.n ?? 0;
  });
  return { items, total, limit: q.limit, offset: q.offset };
}

/* ------------------------------------------------------------------ */
/* Run detail                                                          */
/* ------------------------------------------------------------------ */

interface LinkAuditEntry {
  hunkIndex: number;
  href: string;
  internal: boolean;
  crawled: boolean | null;
}

/** Both views use the last successful draft in the same chronological step log. */
function readDraftingOutput(steps: StepRow[]) {
  const output = steps.findLast(s => s.step === "drafting" && s.status === "succeeded")?.output;
  const o = (output && typeof output === "object" ? output : {}) as Record<string, unknown>;
  const report = (x: unknown): InvariantReport | null => {
    const parsed = InvariantReportSchema.safeParse(x);
    return parsed.success ? parsed.data : null;
  };
  const cann = (o.cannibalization && typeof o.cannibalization === "object" ? o.cannibalization : {}) as Record<string, unknown>;
  const arr = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  return {
    inputs: DraftInputsSchema.safeParse(o.inputs).data ?? null,
    promptVersion: typeof o.promptVersion === "string" ? o.promptVersion : null,
    summary: typeof o.summary === "string" ? o.summary : null,
    targetQueries: arr<unknown>(o.targetQueries).filter((x): x is string => typeof x === "string"),
    cannibalization: {
      hunksWithConflicts: typeof cann.hunksWithConflicts === "number" ? cann.hunksWithConflicts : 0,
      conflicts: arr<CannibalizationConflict>(cann.conflicts),
      targetQueryConflicts: arr<CannibalizationConflict>(cann.targetQueryConflicts),
    },
    linkAudit: arr<LinkAuditEntry>(o.linkAudit),
    diffStats: o.diffStats ?? null,
    invariantReports: { initial: report(o.initialInvariantReport), final: report(o.finalInvariantReport) },
    locateErrors: { initial: arr<LocateError>(o.initialLocateErrors), final: arr<LocateError>(o.finalLocateErrors) },
    repair: o.repair ?? null,
  };
}

/** Unified diff of the section(s) one hunk changes (heading + body), or the locate error when it no longer applies. */
function sectionDiff(path: string, sections: PageSection[], hunk: RefreshHunk) {
  const res = applyHunks(sections, [hunk]);
  if (res.errors.length > 0) return { diff: null, sectionAnchor: null, applyError: res.errors[0] ?? null };
  const before: PageSection[] = [];
  const after: PageSection[] = [];
  res.sections.forEach((s, i) => {
    const orig = sections[i];
    if (orig && orig.markdown !== s.markdown) {
      before.push(orig);
      after.push(s);
    }
  });
  const render = (list: PageSection[]) => renderSectionsMarkdown("", list);
  const anchor = after[0]?.anchor ?? hunk.anchor;
  return {
    diff: before.length ? unifiedDiff(render(before), render(after), `${path}#${anchor}`) : "",
    sectionAnchor: anchor,
    applyError: null,
  };
}

// A no-edit assessment describes the draft, not the status of offers already on the page.
async function currentOfferReview(db: Db, workspaceId: string, pageId: string) {
  try {
    const finding = await findOfferCopyContradictions(db, workspaceId, { pageId });
    const row = finding?.reviews?.find(r => r.pageId === pageId);
    if (!row) return null;
    const decision = row.latest?.current ? row.latest.decision : "unreviewed" as const;
    return { decision, offers: [...new Set(row.excerpts.map(item => item.offer))] };
  } catch {
    // Report an unavailable check without hiding a completed run.
    return { decision: "unavailable" as const, offers: [] };
  }
}

/** A new sync alone is not a reason to spend a model call. Surface the first usable
 * live comparison for the latest unchanged assessment without changing the cooldown. */
async function newSearchComparison(db: Db, run: typeof refreshRuns.$inferSelect) {
  const { workspaceId, pageId } = run;
  const [site] = await db.select({
    gscLastSyncAt: workspaces.gscLastSyncAt,
    gscBatchId: workspaces.gscBatchId,
    latestRun: sql<string>`(select id from refresh_runs where workspace_id = ${workspaceId}
      and page_id = ${pageId} order by created_at desc, id desc limit 1)`,
  }).from(workspaces).where(and(
    eq(workspaces.id, workspaceId), eq(workspaces.gscMode, "live_oauth"),
    sql`${workspaces.archivedAt} is null and ${workspaces.gscRefreshTokenEnc} is not null
      and ${workspaces.gscLastError} is null and ${workspaces.gscLastSyncAt} > ${run.createdAt.toISOString()}`,
  ));
  if (!site || site.latestRun !== run.id || !searchIsCurrent(site)) return null;
  const summary = await loadGscSummary(db, pageId, { workspaceId, source: "live_oauth" });
  if (!summary?.comparable || !summary.lastWindow.impressions) return null;
  // The ranking engine scales an earlier period of 4–8 weeks to a four-week equivalent.
  // Both "to" values in the GSC summary are week starts, not inclusive end dates.
  const period = ({ clicks, impressions, from, to }: typeof summary.lastWindow) => ({
    clicks, impressions, from, through: new Date(Date.parse(to) + 6 * 86400000).toISOString().slice(0, 10),
  });
  return { prior: period(summary.firstWindow), recent: period(summary.lastWindow) };
}

export async function getRunDetail(db: Db, runId: string) {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw notFound("refresh run", runId);
  const [[page], [ws], [active]] = await Promise.all([
    db.select({ ...getTableColumns(pages), lastNoChangeAt }).from(pages).where(and(eq(pages.id, run.pageId), eq(pages.workspaceId, run.workspaceId))),
    db.select({ cooldownDays: workspaces.cooldownDays }).from(workspaces).where(eq(workspaces.id, run.workspaceId)),
    run.state === "failed" || run.state === "no_changes"
      ? db.select({ id: refreshRuns.id }).from(refreshRuns).where(and(
          eq(refreshRuns.workspaceId, run.workspaceId), eq(refreshRuns.pageId, run.pageId),
          inArray(refreshRuns.state, ACTIVE_RUN_STATES),
        )).orderBy(desc(refreshRuns.createdAt), asc(refreshRuns.id)).limit(1)
      : [],
  ]);
  if (!page) throw notFound("page", run.pageId);

  const [hunkRows, claimRows, [ev], stepRows, publications, versions, ledger] = await Promise.all([
    db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal)),
    db
      .select({
        id: claimVerifications.id,
        hunkId: claimVerifications.hunkId,
        claim: claimVerifications.claim,
        claimType: claimVerifications.claimType,
        status: claimVerifications.status,
        factId: claimVerifications.factId,
        sourceUrl: claimVerifications.sourceUrl,
        sourceCrawledAt: pages.lastCrawledAt,
        sourceFailure: pages.latestFetchFailure,
        sourceHttpStatus: pages.httpStatus,
        evidenceSnippet: claimVerifications.evidenceSnippet,
        evidenceVerbatim: claimVerifications.evidenceVerbatim,
        downgradedFrom: claimVerifications.downgradedFrom,
        origin: claimVerifications.origin,
        reasoning: claimVerifications.reasoning,
        verifierModel: claimVerifications.verifierModel,
        factStatement: brandFacts.statement,
        factCategory: brandFacts.category,
        factSourceUrl: brandFacts.sourceUrl,
        factEvidenceSnippet: brandFacts.evidenceSnippet,
        factVerifiedVerbatim: brandFacts.verifiedVerbatim,
      })
      .from(claimVerifications)
      .leftJoin(brandFacts, and(eq(brandFacts.id, claimVerifications.factId), eq(brandFacts.workspaceId, run.workspaceId)))
      .leftJoin(pages, and(eq(pages.workspaceId, run.workspaceId), eq(pages.url,
        sql<string>`coalesce(${claimVerifications.sourceUrl}, ${brandFacts.sourceUrl})`)))
      .where(eq(claimVerifications.refreshRunId, runId))
      .orderBy(asc(claimVerifications.createdAt), asc(claimVerifications.id)),
    db.select().from(evalRuns).where(eq(evalRuns.refreshRunId, runId)).orderBy(desc(evalRuns.createdAt)).limit(1),
    db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt), asc(runSteps.id)),
    db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId)).orderBy(desc(cmsPublications.createdAt)),
    db
      .select({
        id: pageVersions.id,
        version: pageVersions.version,
        source: pageVersions.source,
        contentHash: pageVersions.contentHash,
        refreshRunId: pageVersions.refreshRunId,
        cmsPublicationId: pageVersions.cmsPublicationId,
        createdAt: pageVersions.createdAt,
      })
      .from(pageVersions)
      .where(eq(pageVersions.pageId, page.id))
      .orderBy(desc(pageVersions.version)),
    db
      .select({
        purpose: llmCostLedger.purpose,
        calls: sql<number>`count(*)::int`,
        costUsd: sql<number>`coalesce(sum(${llmCostLedger.costUsd}), 0)::float8`,
        costIsEstimate: sql<boolean>`bool_or(${llmCostLedger.costIsEstimate})`,
        inputTokens: sql<number>`coalesce(sum(${llmCostLedger.inputTokens}), 0)::float8`,
        outputTokens: sql<number>`coalesce(sum(${llmCostLedger.outputTokens}), 0)::float8`,
        cacheReadTokens: sql<number>`coalesce(sum(${llmCostLedger.cacheReadTokens}), 0)::float8`,
        cacheWriteTokens: sql<number>`coalesce(sum(${llmCostLedger.cacheWriteTokens}), 0)::float8`,
        latencyMs: sql<number>`coalesce(sum(${llmCostLedger.latencyMs}), 0)::float8`,
        models: sql<string[]>`array_agg(distinct ${llmCostLedger.model})`,
      })
      .from(llmCostLedger)
      .where(eq(llmCostLedger.refreshRunId, runId))
      .groupBy(llmCostLedger.purpose)
      .orderBy(llmCostLedger.purpose),
  ]);

  const draft = readDraftingOutput(stepRows);
  const judge = ev?.judge ?? null;

  const claimsByHunk = new Map<string, typeof claimRows>();
  for (const c of claimRows) claimsByHunk.set(c.hunkId, [...(claimsByHunk.get(c.hunkId) ?? []), c]);
  const gate = await liveEligibility(db, runId, hunkRows.map((h) => h.id));
  const contexts = new Map<string, EvidenceContext | null>();
  const nearby = (url: string | null, quote: string | null) => {
    if (!quote || !url || run.state !== "awaiting_approval" || !gate.savedPage) return null;
    const key = JSON.stringify([url, quote]);
    if (!contexts.has(key)) contexts.set(key, evidenceContext(gate.savedPage(url), quote));
    return contexts.get(key) ?? null;
  };

  const hunks = hunkRows.map((r, idx) => {
    const stored = claimsByHunk.get(r.id) ?? [];
    // Both queries use the same stable order. Additional warnings exist only during live review.
    const checked = gate.checkedClaims?.get(r.id);
    const claims = r.editedText !== null ? [] : checked ? checked.map((claim, index) => ({
      sourceCrawledAt: null, sourceFailure: null, sourceHttpStatus: null, factSourceUrl: null, factEvidenceSnippet: null, factCategory: null, factStatement: null, factVerifiedVerbatim: null,
      ...stored[index],
      ...claim,
      id: stored[index]?.id ?? r.id + "-check-" + index,
      verifierModel: stored[index]?.verifierModel ?? "deterministic",
    })) : stored;
    const claimSummary = emptyClaimSummary();
    for (const c of claims) claimSummary[c.status]++;
    const verdict = r.editedText !== null ? null : verdictFor(judge, idx);
    const effective = hunkOf(r, true);
    const shared = gate.byHunkId.get(r.id) ?? { eligible: false, reasons: ["eligibility unavailable: hunk missing from the gate result"] };
    const eligibility: ApprovalEligibility = {
      eligible: shared.eligible,
      ...(shared.retiredFact ? { retiredFact: true } : {}),
      reasons: shared.reasons,
      warnings: reviewWarnings(claims.map((c) => c.status), verdict?.verdict ?? null),
    };
    return {
      id: r.id,
      ordinal: r.ordinal,
      hunkIndex: idx,
      sectionHeading: r.sectionHeading,
      anchor: r.anchor,
      changeType: r.changeType,
      originalText: r.originalText,
      proposedText: r.proposedText,
      editedText: r.editedText,
      effectiveText: effective.proposedText,
      rationale: r.rationale,
      evidenceSignals: r.evidenceSignals,
      citedUrls: r.citedUrls,
      riskLevel: r.riskLevel,
      invariantsPassed: r.invariantsPassed,
      invariantViolations: r.invariantViolations,
      cannibalization: r.cannibalization,
      reviewStatus: r.reviewStatus,
      reviewVersion: r.reviewVersion,
      rejectionReason: r.rejectionReason,
      rejectionNote: r.rejectionNote,
      claims: claims.map((c) => ({
        id: c.id,
        claim: c.claim,
        claimType: c.claimType,
        status: c.status,
        factId: c.factId,
        sourceUrl: c.sourceUrl ?? c.factSourceUrl,
        sourceCrawledAt: iso(c.sourceCrawledAt),
        sourceFailure: run.state !== "awaiting_approval" ? null : c.sourceFailure ??
          (c.sourceHttpStatus && c.sourceHttpStatus >= 400 ? { at: iso(c.sourceCrawledAt), status: c.sourceHttpStatus } : null),
        context: shared.retiredFact ? null : nearby(c.sourceUrl ?? c.factSourceUrl, c.evidenceSnippet ?? c.factEvidenceSnippet),
        evidenceSnippet: c.evidenceSnippet ?? (shared.retiredFact ? null : c.factEvidenceSnippet),
        evidenceVerbatim: c.evidenceVerbatim,
        downgradedFrom: c.downgradedFrom,
        origin: c.origin,
        reasoning: c.reasoning,
        verifierModel: c.verifierModel,
        fact:
          c.factId && c.factStatement !== null
            ? {
                id: c.factId,
                statement: c.factStatement,
                category: c.factCategory,
                sourceUrl: c.factSourceUrl,
                evidenceSnippet: c.factEvidenceSnippet,
                verifiedVerbatim: c.factVerifiedVerbatim,
              }
            : null,
      })),
      claimSummary,
      judgeVerdict: verdict,
      linkAudit: draft.linkAudit.filter((l) => l.hunkIndex === idx),
      textDiff: unifiedDiff(r.originalText, effective.proposedText, `${page.path}#${r.anchor} (hunk ${r.ordinal}, ${r.changeType})`),
      section: sectionDiff(page.path, page.sections, effective),
      approvalEligibility: eligibility,
      exception: gate.exceptions?.get(r.id) ?? null,
      createdAt: iso(r.createdAt),
    };
  });

  // The draft diff includes unsigned edits. Reconstruct a delivery from approved wording only.
  const deliveryStarted = run.state === "publishing" || run.state === "published";
  const included = hunkRows.filter(r => deliveryStarted ? r.reviewStatus === "approved" : r.reviewStatus !== "rejected");
  const applied = applyHunks(page.sections, included.map((r) => hunkOf(r, true)));
  const before = renderSectionsMarkdown(page.h1, page.sections);
  const after = renderSectionsMarkdown(page.h1, applied.sections);
  const claimSummary = emptyClaimSummary();
  for (const h of hunks) for (const c of h.claims) claimSummary[c.status]++;

  const ledgerTotal = ledger.reduce((s, r) => s + r.costUsd, 0);
  const eligibleIds = hunks.filter((h) => h.approvalEligibility.eligible).map((h) => h.id);
  const bulkApprovable = hunks.filter((h) => h.approvalEligibility.eligible && h.reviewStatus === "pending").map((h) => h.id);

  return {
    newSearchComparison: run.state === "no_changes" && run.completedAt && draft.inputs &&
      !(draft.inputs.searchSource === "live_oauth" && draft.inputs.comparison === "available") &&
      page.lastNoChangeAt?.getTime() === run.completedAt.getTime() && !page.locked &&
      !page.latestFetchFailure && page.httpStatus < 400 && run.baseContentHash === page.contentHash
      ? await newSearchComparison(db, run) : null,
    offerReview: run.state === "no_changes" && page.pageType === "blog"
      ? await currentOfferReview(db, run.workspaceId, page.id) : null,
    run: {
      id: run.id,
      workspaceId: run.workspaceId,
      pageId: run.pageId,
      state: run.state,
      trigger: run.trigger,
      brandProfileId: run.brandProfileId,
      baseContentHash: run.baseContentHash,
      revisionHash: run.revisionHash,
      llmProvider: run.llmProvider,
      draftModel: run.draftModel,
      autoApprovable: run.state === "awaiting_approval" && hunks.some((h) => !h.approvalEligibility.eligible) ? false : run.autoApprovable,
      cooldownOverride: run.cooldownOverride,
      publishAdapter: run.publishAdapter,
      reviewNote: run.reviewNote,
      noChangeReason: run.noChangeReason,
      reviewedAt: iso(run.reviewedAt),
      totalCostUsd: run.totalCostUsd,
      error: run.error,
      startedAt: iso(run.startedAt),
      completedAt: iso(run.completedAt),
      createdAt: iso(run.createdAt),
      updatedAt: iso(run.updatedAt),
    },
    page: {
      id: page.id,
      url: page.url,
      path: page.path,
      title: page.title,
      h1: page.h1,
      pageType: page.pageType,
      wordCount: page.wordCount,
      activeRunId: active?.id ?? null,
      contentHash: page.contentHash,
      latestFetchFailure: page.latestFetchFailure ?? (page.httpStatus >= 400 ? { at: page.lastCrawledAt.toISOString(), status: page.httpStatus } : null),
      snapshotChangedSinceRun: run.baseContentHash !== null && run.baseContentHash !== page.contentHash,
      locked: page.locked,
      lastCrawledAt: iso(page.lastCrawledAt),
      cooldown: cooldownStatus(page.lastPublishedAt, ws?.cooldownDays ?? 28, new Date(), page.lastNoChangeAt),
    },
    priority: { score: run.priorityScore, breakdown: run.priorityBreakdown },
    draft,
    hunks,
    pageDiff: {
      diff: unifiedDiff(before, after, page.path),
      includedHunkIds: included.map((r) => r.id),
      appliedHunkIds: applied.applied.map((i) => included[i]?.id).filter((id): id is string => !!id),
      applyErrors: applied.errors.map((e) => ({ ...e, hunkId: included[e.hunkIndex]?.id ?? null })),
    },
    claimSummary,
    eval: ev && !hunkRows.some((h) => h.editedText !== null)
      ? {
          id: ev.id,
          judgeModel: ev.judgeModel,
          rubricVersion: ev.rubricVersion,
          overallScore: ev.overallScore,
          scores: ev.judge.scores,
          hunkVerdicts: ev.judge.hunkVerdicts,
          failureModes: ev.judge.failureModes,
          critique: ev.judge.critique,
          deterministicPassed: ev.deterministicPassed,
          invariantReport: ev.invariantReport,
          claimSummary: ev.claimSummary,
          passed: ev.passed,
          gateReasons: ev.gateReasons,
          costUsd: ev.costUsd,
          createdAt: iso(ev.createdAt),
        }
      : null,
    approval: {
      policy: GATE_POLICY,
      /** Same function as bulkApprove (src/feedback/eligibility.ts), live re-check. */
      source: "feedback.runApprovalEligibility",
      error: gate.error,
      eligibleHunkIds: eligibleIds,
      /** Pending AND eligible: exactly what POST /runs/:runId/bulk-approve (no override) would approve. */
      bulkApprovableHunkIds: bulkApprovable,
      eligible: eligibleIds.length,
      blocked: hunks.length - eligibleIds.length,
      pending: hunks.filter((h) => h.reviewStatus === "pending").length,
    },
    steps: stepRows.map(stepSummary),
    publications: publications.map(publicationOf),
    versions: versions.map((v) => ({ ...v, createdAt: iso(v.createdAt) })),
    cost: {
      totalUsd: usd(ledgerTotal > 0 ? ledgerTotal : run.totalCostUsd),
      costIsEstimate: ledger.some((l) => l.costIsEstimate),
      byPurpose: ledger.map((l) => ({ ...l, costUsd: usd(l.costUsd) })),
    },
  };
}

type StepRow = typeof runSteps.$inferSelect;
type PublicationRow = typeof cmsPublications.$inferSelect;

function stepSummary(s: StepRow) {
  return {
    id: s.id,
    step: s.step,
    status: s.status,
    attempt: s.attempt,
    error: s.error,
    costUsd: s.costUsd,
    startedAt: iso(s.startedAt),
    finishedAt: iso(s.finishedAt),
    durationMs: s.durationMs,
  };
}

export function publicationOf(p: PublicationRow) {
  return {
    ...p,
    publishedAt: iso(p.publishedAt),
    rolledBackAt: iso(p.rolledBackAt),
    createdAt: iso(p.createdAt),
  };
}

export async function getRunSteps(db: Db, runId: string) {
  const [run] = await db.select({ id: refreshRuns.id, state: refreshRuns.state }).from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw notFound("refresh run", runId);
  const rows = await db.select().from(runSteps).where(eq(runSteps.refreshRunId, runId)).orderBy(asc(runSteps.startedAt), asc(runSteps.id));
  return {
    runId, state: run.state, draftInputs: readDraftingOutput(rows).inputs,
    steps: rows.map((s) => ({ ...stepSummary(s), input: s.input, output: s.output })),
  };
}

export async function getRunPublications(db: Db, runId: string) {
  const [run] = await db.select({ id: refreshRuns.id }).from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw notFound("refresh run", runId);
  const rows = await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId)).orderBy(desc(cmsPublications.createdAt));
  return { runId, items: rows.map(publicationOf) };
}
