import { and, desc, eq, inArray } from "drizzle-orm";
import {
  AUTO_LOCKED_PATHS,
  RUN_STATES,
  TERMINAL_RUN_STATES,
  findPageClusters,
  type CannibalizationPage,
  type GscSource,
  type PriorityBreakdown,
  type RunState,
} from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { brandProfiles, pages, refreshRuns, workspaces } from "../db/schema.js";
import { aeoSummary } from "../aeo/stability.js";
import { loadGscSignals } from "../gsc/metrics.js";
import { buildIdf, computeStaleness, matchAeoPrompts, scoreCandidate, type AeoPromptSignal, type RelevancePage } from "./score.js";

export interface Ranked {
  pageId: string;
  url: string;
  title: string;
  score: number;
  breakdown: PriorityBreakdown;
}

export interface PageCluster {
  urls: string[];
  reason: string;
}

export interface PrioritizeResult {
  /** Top `limit` non-excluded candidates, never two from the same cannibalization cluster. */
  selected: Ranked[];
  /** Every blog candidate, score desc (excluded ones included, flagged with reasons). */
  ranked: Ranked[];
  clusters: PageCluster[];
  gscSource: GscSource;
  /** AEO prompts that contributed (had ≥1 successful probe run in the batch). */
  aeoPromptsUsed: number;
  warnings: string[];
}

const DAY_MS = 86_400_000;

/** States in which a refresh run still "owns" its page (everything except published / rejected / failed). */
export const ACTIVE_RUN_STATES: RunState[] = RUN_STATES.filter((s) => !TERMINAL_RUN_STATES.includes(s));

function normalizePath(p: string): string {
  let path = p.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      /* keep as-is */
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Greedy top-N selection with cannibalization dedupe. Walks `ranked` (already score-desc); skips excluded pages;
 * a page sharing a cluster with an already-selected page is skipped and annotated
 * `cannibalization_cluster_with:<selected url>` (and marked excluded) so the UI can explain why it was passed over.
 * Pages with an in-flight run (`inFlightUrls`) hold their clusters too: a sibling is skipped with
 * `cannibalization_cluster_in_flight:<url>` until that run is published/rejected/failed — two pages of one topic
 * cluster are never refreshed toward the same queries at the same time, across ticks, not just within one batch.
 * Pure: returns new Ranked objects for annotated pages, inputs are not mutated.
 */
export function selectCandidates(
  ranked: Ranked[],
  clusters: Pick<PageCluster, "urls">[],
  limit: number,
  opts: { inFlightUrls?: Iterable<string> } = {},
): { selected: Ranked[]; ranked: Ranked[] } {
  const clustersOf = new Map<string, number[]>();
  clusters.forEach((c, i) => {
    for (const u of c.urls) clustersOf.set(u, [...(clustersOf.get(u) ?? []), i]);
  });
  const takenCluster = new Map<number, string>(); // cluster index → selected url
  const inFlightCluster = new Map<number, string>(); // cluster index → url of a page with an in-flight run
  for (const u of opts.inFlightUrls ?? []) for (const ci of clustersOf.get(u) ?? []) if (!inFlightCluster.has(ci)) inFlightCluster.set(ci, u);
  const selected: Ranked[] = [];
  const out: Ranked[] = [];
  for (const r of ranked) {
    if (selected.length >= limit || r.breakdown.excluded) {
      out.push(r);
      continue;
    }
    const inFlight = (clustersOf.get(r.url) ?? [])
      .map((ci) => inFlightCluster.get(ci))
      .find((u): u is string => u !== undefined && u !== r.url);
    if (inFlight) {
      out.push({
        ...r,
        breakdown: {
          ...r.breakdown,
          excluded: true,
          exclusionReasons: [...r.breakdown.exclusionReasons, `cannibalization_cluster_in_flight:${inFlight}`],
        },
      });
      continue;
    }
    const conflict = (clustersOf.get(r.url) ?? []).map((ci) => takenCluster.get(ci)).find((u): u is string => u !== undefined);
    if (conflict) {
      out.push({
        ...r,
        breakdown: {
          ...r.breakdown,
          excluded: true,
          exclusionReasons: [...r.breakdown.exclusionReasons, `cannibalization_cluster_with:${conflict}`],
        },
      });
      continue;
    }
    for (const ci of clustersOf.get(r.url) ?? []) takenCluster.set(ci, r.url);
    selected.push(r);
    out.push(r);
  }
  return { selected, ranked: out };
}

/**
 * Rank crawled blog pages for refresh and pick the top `limit` (spec §2.3 guardrails + §2.6 signals):
 * GSC decay / CTR drop, striking distance, AEO gap (from probe batch `batchId`) and staleness, with
 * locks, cooldowns, in-flight run locks and cannibalization-cluster dedupe applied.
 */
export async function prioritizeCandidates(
  db: Db,
  workspaceId: string,
  opts: { batchId: string; limit?: number; now?: Date; cooldownDays?: number; gscSource?: GscSource },
): Promise<PrioritizeResult> {
  const limit = opts.limit ?? 5;
  const now = opts.now ?? new Date();
  const warnings: string[] = [];

  const [ws] = await db
    .select({ cooldownDays: workspaces.cooldownDays, gscMode: workspaces.gscMode })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!ws) throw new Error(`prioritizeCandidates: workspace ${workspaceId} not found`);
  const cooldownDays = opts.cooldownDays ?? ws.cooldownDays;
  const gscSource = opts.gscSource ?? ws.gscMode;

  const [profileRow] = await db
    .select({ profile: brandProfiles.profile })
    .from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)))
    .orderBy(desc(brandProfiles.version))
    .limit(1);
  const lockedPaths = new Set([...AUTO_LOCKED_PATHS, ...(profileRow?.profile.lockedPages ?? [])].map(normalizePath));

  const allPages = await db
    .select({
      id: pages.id,
      url: pages.url,
      path: pages.path,
      pageType: pages.pageType,
      title: pages.title,
      h1: pages.h1,
      sections: pages.sections,
      publishedAt: pages.publishedAt,
      modifiedAt: pages.modifiedAt,
      locked: pages.locked,
      lockReason: pages.lockReason,
      lastPublishedAt: pages.lastPublishedAt,
    })
    .from(pages)
    .where(eq(pages.workspaceId, workspaceId));
  const headingsOf = (p: (typeof allPages)[number]): string[] =>
    p.sections.filter((s) => s.level >= 2 && s.level <= 3 && s.heading.trim()).map((s) => s.heading);
  const blogPages = allPages.filter((p) => p.pageType === "blog");
  if (blogPages.length === 0) warnings.push("no crawled blog pages");

  const activeRuns = await db
    .select({ id: refreshRuns.id, pageId: refreshRuns.pageId, state: refreshRuns.state })
    .from(refreshRuns)
    .where(and(eq(refreshRuns.workspaceId, workspaceId), inArray(refreshRuns.state, ACTIVE_RUN_STATES)));
  const runByPage = new Map(activeRuns.map((r) => [r.pageId, r]));

  const gsc = await loadGscSignals(db, workspaceId, { source: gscSource });
  if (gsc.size === 0) warnings.push(`no GSC rows for source ${gscSource}`);

  const summary = await aeoSummary(db, opts.batchId);
  const prompts: AeoPromptSignal[] = summary.prompts
    .filter((p): p is typeof p & { mentionRate: number } => p.mentionRate !== null)
    .map((p) => ({ promptId: p.promptId, text: p.text, mentionRate: p.mentionRate }));
  if (prompts.length === 0) warnings.push(`AEO batch ${opts.batchId} has no successful probe runs; aeoGap is 0 for every page`);

  const relevancePages = new Map<string, RelevancePage>(
    blogPages.map((p) => [p.id, { title: p.title, h1: p.h1, headings: headingsOf(p), path: p.path }]),
  );
  const idf = buildIdf([...relevancePages.values()]);

  const ranked: Ranked[] = blogPages.map((p) => {
    const reasons: string[] = [];
    if (p.locked) reasons.push(p.lockReason ? `locked_page:${p.lockReason}` : "locked_page");
    if (lockedPaths.has(normalizePath(p.path))) reasons.push(`locked_path:${normalizePath(p.path)}`);
    if (p.lastPublishedAt && now.getTime() - p.lastPublishedAt.getTime() < cooldownDays * DAY_MS) {
      const until = new Date(p.lastPublishedAt.getTime() + cooldownDays * DAY_MS).toISOString().slice(0, 10);
      reasons.push(`cooldown_until:${until}`);
    }
    const run = runByPage.get(p.id);
    if (run) reasons.push(`active_run:${run.state}:${run.id}`);

    const breakdown = scoreCandidate({
      gsc: gsc.get(p.id) ?? null,
      aeoMatches: matchAeoPrompts(prompts, relevancePages.get(p.id)!, { idf }),
      staleness: computeStaleness(p, now).score,
      exclusionReasons: reasons,
    });
    return { pageId: p.id, url: p.url, title: p.title, score: breakdown.total, breakdown };
  });
  ranked.sort((a, b) => b.score - a.score || a.url.localeCompare(b.url));

  const corpus: CannibalizationPage[] = allPages.map((p) => ({
    url: p.url,
    title: p.title,
    h1: p.h1,
    path: p.path,
    headings: headingsOf(p),
  }));
  const clusters = findPageClusters(corpus);
  const inFlightUrls = allPages.filter((p) => runByPage.has(p.id)).map((p) => p.url);
  const result = selectCandidates(ranked, clusters, limit, { inFlightUrls });
  if (result.selected.length < limit) warnings.push(`only ${result.selected.length}/${limit} eligible candidates`);

  return { ...result, clusters, gscSource, aeoPromptsUsed: prompts.length, warnings };
}
