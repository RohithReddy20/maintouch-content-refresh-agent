/**
 * Loads everything a refresh step needs from persisted state only (no in-memory carry-over between steps).
 */
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import {
  AUTO_LOCKED_PATHS,
  type BrandProfile,
  type CannibalizationPage,
  type InvariantContext,
  type PageSection,
  type PriorityBreakdown,
  type RefreshHunk,
  type StoredBrandFact,
} from "@maintouch/shared";
import {
  aeoProbeRuns,
  aeoPrompts,
  brandFacts,
  brandProfiles,
  gscMetrics,
  pages,
  refreshRuns,
  workspaces,
} from "../db/schema.js";
import { isTerminal, NonRetryableError, type DbExecutor, type RefreshRunRow } from "./state-machine.js";

export type PageRow = typeof pages.$inferSelect;
export type WorkspaceRow = typeof workspaces.$inferSelect;

export interface ActiveBrandProfile {
  id: string;
  version: number;
  profile: BrandProfile;
  /** See factsProfileIdOf. */
  factsProfileId: string | null;
}

/** Aggregated multi-sample AEO evidence for one prompt matched to the page (from the latest probe batch). */
export interface AeoPromptEvidence {
  promptId: string;
  text: string;
  relevance: number;
  mentionRate: number;
  batchId: string | null;
  perEngine: { engineSlot: string; engines: string[]; runs: number; mentions: number; label: string }[];
  competitorsMentioned: string[];
  citedDomains: string[];
}

/** Week-level GSC summary for the page (fixture replay or live). */
export interface GscPageSummary {
  source: "fixture_replay" | "live_oauth";
  weeks: number;
  firstWindow: { from: string; to: string; clicks: number; impressions: number; ctr: number };
  lastWindow: { from: string; to: string; clicks: number; impressions: number; ctr: number };
  clicksChangePct: number | null;
  ctrChangePct: number | null;
  topQueries: { query: string; clicks: number; impressions: number; latestPosition: number }[];
}

export interface SiteIndexEntry {
  url: string;
  title: string;
  pageType: PageRow["pageType"];
}

export interface RefreshContext {
  run: RefreshRunRow;
  page: PageRow;
  workspace: WorkspaceRow;
  siteOrigin: string;
  profile: ActiveBrandProfile;
  facts: StoredBrandFact[];
  /** Every OTHER crawled page in the workspace (cannibalization corpus). */
  corpus: CannibalizationPage[];
  /** Every crawled page (incl. this one), sorted by URL — internal-link targets; stable across pages for caching. */
  siteIndex: SiteIndexEntry[];
  /** Markdown of every crawled page keyed by URL (claim evidence). */
  pageTextByUrl: Record<string, string>;
  priority: PriorityBreakdown | null;
  aeoEvidence: AeoPromptEvidence[];
  gsc: GscPageSummary | null;
  lockedPaths: string[];
  lockedAnchors: string[];
  bannedClaims: string[];
}

const uniq = <T>(xs: Iterable<T>): T[] => [...new Set(xs)];

export async function loadActiveProfile(
  db: DbExecutor,
  workspaceId: string,
  preferredId?: string | null,
): Promise<ActiveBrandProfile | null> {
  const select = {
    id: brandProfiles.id,
    version: brandProfiles.version,
    profile: brandProfiles.profile,
    factsProfileId: brandProfiles.factsProfileId,
  };
  if (preferredId) {
    const [row] = await db.select(select).from(brandProfiles).where(eq(brandProfiles.id, preferredId));
    if (row) return row;
  }
  const [row] = await db
    .select(select)
    .from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)))
    .orderBy(desc(brandProfiles.version))
    .limit(1);
  return row ?? null;
}

/**
 * brand_profiles id that owns the brand_facts rows for this profile version. Versions created by accepting a
 * proposed rule inherit the facts of the version they were derived from (brand_profiles.facts_profile_id).
 */
export function factsProfileIdOf(profile: { id: string; factsProfileId?: string | null }): string {
  return profile.factsProfileId ?? profile.id;
}

export function lockedPathsFor(profile: BrandProfile | null): string[] {
  return uniq([...AUTO_LOCKED_PATHS, ...(profile?.lockedPages ?? [])]);
}

export function lockedAnchorsFor(page: Pick<PageRow, "path" | "lockedSections">, profile: BrandProfile | null): string[] {
  const fromProfile = (profile?.lockedSections ?? []).filter((s) => s.path === page.path).map((s) => s.anchor);
  return uniq([...page.lockedSections, ...fromProfile]);
}

export async function loadRefreshContext(db: DbExecutor, runId: string): Promise<RefreshContext> {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new NonRetryableError(`refresh run ${runId} not found`);
  const [page] = await db.select().from(pages).where(eq(pages.id, run.pageId));
  if (!page) throw new NonRetryableError(`page ${run.pageId} for run ${runId} not found`);
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
  if (!workspace) throw new NonRetryableError(`workspace ${run.workspaceId} not found`);

  const profile = await loadActiveProfile(db, run.workspaceId, run.brandProfileId);
  if (!profile) {
    throw new NonRetryableError(
      `workspace ${run.workspaceId} has no active brand profile — run brand extraction before drafting`,
    );
  }

  const factRows = await db
    .select()
    .from(brandFacts)
    .where(and(eq(brandFacts.brandProfileId, factsProfileIdOf(profile)), eq(brandFacts.verifiedVerbatim, true)))
    .orderBy(brandFacts.sourceUrl, brandFacts.category, brandFacts.id);
  const facts: StoredBrandFact[] = factRows.map((f) => ({
    id: f.id,
    category: f.category,
    statement: f.statement,
    sourceUrl: f.sourceUrl,
    evidenceSnippet: f.evidenceSnippet,
    confidence: f.confidence,
    verifiedVerbatim: f.verifiedVerbatim,
  }));

  const allPages = await db
    .select({
      id: pages.id,
      url: pages.url,
      path: pages.path,
      title: pages.title,
      h1: pages.h1,
      pageType: pages.pageType,
      sections: pages.sections,
      markdown: pages.markdown,
      httpStatus: pages.httpStatus,
    })
    .from(pages)
    .where(eq(pages.workspaceId, run.workspaceId))
    .orderBy(pages.url);
  const okPages = allPages.filter((p) => p.httpStatus < 400);

  const keywordsByPage = await loadGscKeywords(db, run.workspaceId);
  const corpus: CannibalizationPage[] = okPages
    .filter((p) => p.id !== page.id)
    .map((p) => ({
      url: p.url,
      title: p.title,
      h1: p.h1,
      path: p.path,
      headings: p.sections.map((s: PageSection) => s.heading).filter((h) => h.trim().length > 0),
      keywords: keywordsByPage.get(p.id) ?? [],
    }));

  const pageTextByUrl: Record<string, string> = {};
  for (const p of okPages) pageTextByUrl[p.url] = p.markdown;
  pageTextByUrl[page.url] = page.markdown;

  const priority = run.priorityBreakdown ?? null;

  return {
    run,
    page,
    workspace,
    siteOrigin: new URL(workspace.siteUrl).origin,
    profile,
    facts,
    corpus,
    siteIndex: okPages.map((p) => ({ url: p.url, title: p.title, pageType: p.pageType })),
    pageTextByUrl,
    priority,
    aeoEvidence: await loadAeoEvidence(db, priority),
    gsc: await loadGscSummary(db, page.id),
    lockedPaths: lockedPathsFor(profile.profile),
    lockedAnchors: lockedAnchorsFor(page, profile.profile),
    bannedClaims: profile.profile.bannedClaims,
  };
}

/** InvariantContext for the shared deterministic checker, built from persisted state. */
export function invariantContextFor(ctx: RefreshContext, hunks: RefreshHunk[]): InvariantContext {
  const { page } = ctx;
  return {
    page: {
      url: page.url,
      path: page.path,
      canonicalUrl: page.canonicalUrl,
      sections: page.sections,
      internalLinks: page.internalLinks,
      locked: page.locked,
      lockedSections: page.lockedSections,
      markdown: page.markdown,
    },
    hunks,
    siteOrigin: ctx.siteOrigin,
    lockedPaths: ctx.lockedPaths,
    lockedAnchors: ctx.lockedAnchors,
    bannedClaims: ctx.bannedClaims,
    diffBudget: ctx.workspace.diffBudget,
    knownInternalUrls: Object.keys(ctx.pageTextByUrl),
  };
}

/* ------------------------------------------------------------------ */
/* Signals                                                             */
/* ------------------------------------------------------------------ */

/** Top GSC queries per page (by impressions) — used as cannibalization keywords for competing pages. */
async function loadGscKeywords(db: DbExecutor, workspaceId: string): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ pageId: gscMetrics.pageId, query: gscMetrics.query, impressions: gscMetrics.impressions })
    .from(gscMetrics)
    .where(eq(gscMetrics.workspaceId, workspaceId));
  const totals = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const byQuery = totals.get(r.pageId) ?? new Map<string, number>();
    byQuery.set(r.query, (byQuery.get(r.query) ?? 0) + r.impressions);
    totals.set(r.pageId, byQuery);
  }
  const out = new Map<string, string[]>();
  for (const [pageId, byQuery] of totals) {
    out.set(
      pageId,
      [...byQuery.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([q]) => q),
    );
  }
  return out;
}

const pctChange = (from: number, to: number): number | null => (from > 0 ? ((to - from) / from) * 100 : null);

export async function loadGscSummary(db: DbExecutor, pageId: string, windowWeeks = 4): Promise<GscPageSummary | null> {
  const rows = await db
    .select({
      query: gscMetrics.query,
      date: gscMetrics.date,
      clicks: gscMetrics.clicks,
      impressions: gscMetrics.impressions,
      position: gscMetrics.position,
      source: gscMetrics.source,
    })
    .from(gscMetrics)
    .where(eq(gscMetrics.pageId, pageId));
  if (rows.length === 0) return null;
  // Prefer live data when both sources exist for the page.
  const source = rows.some((r) => r.source === "live_oauth") ? "live_oauth" : "fixture_replay";
  const data = rows.filter((r) => r.source === source);

  const weeks = uniq(data.map((r) => r.date)).sort();
  const n = Math.min(windowWeeks, Math.max(1, Math.floor(weeks.length / 2)));
  const window = (ws: string[]) => {
    const set = new Set(ws);
    const sel = data.filter((r) => set.has(r.date));
    const clicks = sel.reduce((s, r) => s + r.clicks, 0);
    const impressions = sel.reduce((s, r) => s + r.impressions, 0);
    return { from: ws[0] ?? "", to: ws[ws.length - 1] ?? "", clicks, impressions, ctr: impressions > 0 ? clicks / impressions : 0 };
  };
  const firstWindow = window(weeks.slice(0, n));
  const lastWindow = window(weeks.slice(-n));

  const byQuery = new Map<string, { clicks: number; impressions: number; latestDate: string; latestPosition: number }>();
  for (const r of data) {
    const q = byQuery.get(r.query) ?? { clicks: 0, impressions: 0, latestDate: "", latestPosition: r.position };
    q.clicks += r.clicks;
    q.impressions += r.impressions;
    if (r.date >= q.latestDate) {
      q.latestDate = r.date;
      q.latestPosition = r.position;
    }
    byQuery.set(r.query, q);
  }
  const topQueries = [...byQuery.entries()]
    .sort((a, b) => b[1].impressions - a[1].impressions)
    .slice(0, 8)
    .map(([query, q]) => ({
      query,
      clicks: q.clicks,
      impressions: q.impressions,
      latestPosition: Math.round(q.latestPosition * 10) / 10,
    }));

  return {
    source,
    weeks: weeks.length,
    firstWindow,
    lastWindow,
    clicksChangePct: pctChange(firstWindow.clicks, lastWindow.clicks),
    ctrChangePct: pctChange(firstWindow.ctr, lastWindow.ctr),
    topQueries,
  };
}

/** Per-prompt k/n mention stability, competitors and cited domains from the latest probe batch of each prompt. */
export async function loadAeoEvidence(db: DbExecutor, priority: PriorityBreakdown | null): Promise<AeoPromptEvidence[]> {
  const matched = priority?.matchedAeoPrompts ?? [];
  if (matched.length === 0) return [];
  const promptIds = matched.map((m) => m.promptId).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const runs = promptIds.length
    ? await db
        .select({
          promptId: aeoProbeRuns.promptId,
          batchId: aeoProbeRuns.batchId,
          engineSlot: aeoProbeRuns.engineSlot,
          engine: aeoProbeRuns.engine,
          brandMentioned: aeoProbeRuns.brandMentioned,
          observation: aeoProbeRuns.observation,
          createdAt: aeoProbeRuns.createdAt,
        })
        .from(aeoProbeRuns)
        .where(and(inArray(aeoProbeRuns.promptId, promptIds), eq(aeoProbeRuns.status, "ok")))
    : [];
  // Prompt text from the table if available (priority breakdown also carries it).
  const promptRows = promptIds.length
    ? await db.select({ id: aeoPrompts.id, text: aeoPrompts.text }).from(aeoPrompts).where(inArray(aeoPrompts.id, promptIds))
    : [];
  const textById = new Map(promptRows.map((p) => [p.id, p.text]));

  return matched.map((m) => {
    const forPrompt = runs.filter((r) => r.promptId === m.promptId);
    const latestBatch = forPrompt.reduce<{ batchId: string; at: number } | null>((best, r) => {
      const at = r.createdAt.getTime();
      return !best || at > best.at ? { batchId: r.batchId, at } : best;
    }, null);
    const batchRuns = latestBatch ? forPrompt.filter((r) => r.batchId === latestBatch.batchId) : [];
    const slots = uniq(batchRuns.map((r) => r.engineSlot)).sort();
    return {
      promptId: m.promptId,
      text: textById.get(m.promptId) ?? m.text,
      relevance: m.relevance,
      mentionRate: m.mentionRate,
      batchId: latestBatch?.batchId ?? null,
      perEngine: slots.map((slot) => {
        const rs = batchRuns.filter((r) => r.engineSlot === slot);
        const mentions = rs.filter((r) => r.brandMentioned).length;
        return { engineSlot: slot, engines: uniq(rs.map((r) => r.engine)), runs: rs.length, mentions, label: `${mentions}/${rs.length}` };
      }),
      competitorsMentioned: uniq(batchRuns.flatMap((r) => r.observation.competitorsMentioned)).sort(),
      citedDomains: uniq(batchRuns.flatMap((r) => r.observation.citedDomains)).sort(),
    };
  });
}

/** Other non-terminal runs for the page (run-lock check). */
export async function otherActiveRuns(db: DbExecutor, pageId: string, runId: string): Promise<Pick<RefreshRunRow, "id" | "state">[]> {
  const rows = await db
    .select({ id: refreshRuns.id, state: refreshRuns.state })
    .from(refreshRuns)
    .where(and(eq(refreshRuns.pageId, pageId), ne(refreshRuns.id, runId)));
  return rows.filter((r) => !isTerminal(r.state));
}
