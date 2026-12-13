import { currentSearchRows, lastSearchWeek, searchWindows } from "./windows.js";
import { and, eq, inArray } from "drizzle-orm";
import type { GscSource } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { gscMetrics } from "../db/schema.js";

/* ------------------------------------------------------------------ */
/* Organic CTR curve                                                   */
/* ------------------------------------------------------------------ */

/**
 * Expected organic CTR by average position (blended desktop+mobile, non-branded B2B queries).
 * Shape follows public CTR studies (≈27% at #1, ≈2.5% at #8, <1% on page 2, ~0.1% by #40),
 * shaded down a little for SERPs with AI Overviews / ads. Used both to generate the fixture
 * (CTR consistent with position) and to position-adjust CTR changes when computing `ctrDrop`.
 */
const CTR_CURVE: ReadonlyArray<readonly [position: number, ctr: number]> = [
  [1, 0.27],
  [2, 0.15],
  [3, 0.1],
  [4, 0.07],
  [5, 0.05],
  [6, 0.04],
  [7, 0.031],
  [8, 0.025],
  [9, 0.02],
  [10, 0.017],
  [12, 0.011],
  [15, 0.008],
  [20, 0.005],
  [30, 0.0025],
  [40, 0.0012],
  [60, 0.0005],
];

/** Piecewise-linear expected CTR for an average position (clamped to the curve's range). */
export function expectedCtr(position: number): number {
  const first = CTR_CURVE[0]!;
  const last = CTR_CURVE[CTR_CURVE.length - 1]!;
  if (position <= first[0]) return first[1];
  if (position >= last[0]) return last[1];
  for (let i = 1; i < CTR_CURVE.length; i++) {
    const [p1, c1] = CTR_CURVE[i]!;
    const [p0, c0] = CTR_CURVE[i - 1]!;
    if (position <= p1) return c0 + ((position - p0) / (p1 - p0)) * (c1 - c0);
  }
  return last[1];
}

/** Inverse of `expectedCtr`: the average position at which the curve yields `ctr` (monotonic curve). */
export function positionForCtr(ctr: number): number {
  const first = CTR_CURVE[0]!;
  const last = CTR_CURVE[CTR_CURVE.length - 1]!;
  if (ctr >= first[1]) return first[0];
  if (ctr <= last[1]) return last[0];
  for (let i = 1; i < CTR_CURVE.length; i++) {
    const [p1, c1] = CTR_CURVE[i]!;
    const [p0, c0] = CTR_CURVE[i - 1]!;
    if (ctr >= c1) return p0 + ((c0 - ctr) / (c0 - c1)) * (p1 - p0);
  }
  return last[0];
}

/* ------------------------------------------------------------------ */
/* Per-page signals                                                    */
/* ------------------------------------------------------------------ */

export interface GscRowLite {
  query: string;
  /** Week start, "YYYY-MM-DD" (or a Date). */
  date: string | Date;
  clicks: number;
  impressions: number;
  position: number;
}

export interface StrikingQuery {
  query: string;
  /** Impression-weighted average position over the recent window. */
  position: number;
  /** Total impressions over the recent window. */
  impressions: number;
}

export interface GscPageSignals {
  /** Number of distinct weeks with data. */
  weeks: number;
  comparable: boolean;
  clicksRecent4w: number;
  /** Average weekly clicks over the (up to) 8 weeks before the recent window, ×4 so it is comparable to clicksRecent4w. */
  clicksPrior8wAvg: number;
  impressionsRecent4w: number;
  impressionsPrior8wAvg: number;
  /** Relative click loss recent vs prior, volume-dampened, 0..1. */
  decay: number;
  strikingQueries: StrikingQuery[];
  /** Saturating opportunity score over striking-distance impressions, 0..1. */
  strikingScore: number;
  /** Position-adjusted CTR loss recent vs prior (clicks lost while rankings held), volume-dampened, 0..1. */
  ctrDrop: number;
  ctrRecent: number | null;
  ctrPrior: number | null;
  positionRecent: number | null;
}

export interface GscSignalOptions {
  lastWeek?: string;
  recentWeeks?: number;
  priorWeeks?: number;
  /** Min impressions over the recent window for a query to count as striking distance. */
  strikingMinImpressions?: number;
  strikingMinPosition?: number;
  strikingMaxPosition?: number;
}

/**
 * Thresholds (documented so the breakdown in the approval inbox is explainable):
 * - recent window = last 4 weeks of data; prior window = the 8 weeks before it.
 * - decay is scaled by min(1, prior4w/DECAY_FULL_VOLUME): a page going from 4 → 2 clicks is noise, not a refresh signal.
 * - striking distance = impression-weighted avg position in [8, 20] over the recent window with ≥ 150 impressions
 *   (~40/week — below that a page-2 ranking rarely turns into meaningful clicks even after moving up).
 * - strikingScore = 1 − exp(−Σ impressions·proximity / 6000): ~0.63 at 6,000 proximity-weighted impressions per 4 weeks
 *   (~1,500/week — moving that from position ~12 (≈1.1% CTR) to ~5 (≈5%) is worth ~60 extra clicks/week on a small B2B
 *   blog); proximity is 1.0 at position 8 and 0.5 at position 20 (closer to page 1 = cheaper win). A lower scale saturates
 *   at ~1 for most page-2 pages and stops discriminating.
 * - ctrDrop compares actual/expected CTR (expected from the position curve) recent vs prior, so a CTR fall caused by
 *   losing rankings is attributed to `decay`, while a CTR fall at stable rankings (answer boxes / AI Overviews absorbing
 *   clicks — the AEO symptom) shows up here. Scaled by min(1, prior4wClicks/30): below ~30 clicks the Poisson noise on
 *   the click count (±18%+) is as large as the effect being measured.
 */
export const GSC_SIGNAL_DEFAULTS = {
  recentWeeks: 4,
  priorWeeks: 8,
  strikingMinImpressions: 150,
  strikingMinPosition: 8,
  strikingMaxPosition: 20,
  strikingSaturation: 6000,
  decayFullVolume: 20,
  ctrFullClicks: 30,
} as const;

function dateKey(d: string | Date): string {
  return typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const round = (x: number, digits = 4): number => Number(x.toFixed(digits));

export function computeGscSignals(rows: GscRowLite[], opts: GscSignalOptions = {}): GscPageSignals {
  const recentWeeks = opts.recentWeeks ?? GSC_SIGNAL_DEFAULTS.recentWeeks;
  const priorWeeks = opts.priorWeeks ?? GSC_SIGNAL_DEFAULTS.priorWeeks;
  const minImpr = opts.strikingMinImpressions ?? GSC_SIGNAL_DEFAULTS.strikingMinImpressions;
  const minPos = opts.strikingMinPosition ?? GSC_SIGNAL_DEFAULTS.strikingMinPosition;
  const maxPos = opts.strikingMaxPosition ?? GSC_SIGNAL_DEFAULTS.strikingMaxPosition;

  const weeks = [...new Set(rows.map((r) => dateKey(r.date)))].sort();
  const window = searchWindows(weeks, opts.lastWeek, recentWeeks, priorWeeks);
  const recentSet = new Set(window.recent);
  const priorSet = new Set(window.prior);

  let clicksRecent = 0;
  let clicksPrior = 0;
  let imprRecent = 0;
  let imprPrior = 0;
  let expectedClicksRecent = 0;
  let expectedClicksPrior = 0;
  let posWeightedRecent = 0;
  const byQuery = new Map<string, { impressions: number; posWeighted: number }>();

  for (const r of rows) {
    const k = dateKey(r.date);
    const expected = r.impressions * expectedCtr(r.position);
    if (recentSet.has(k)) {
      clicksRecent += r.clicks;
      imprRecent += r.impressions;
      expectedClicksRecent += expected;
      posWeightedRecent += r.position * r.impressions;
      const q = byQuery.get(r.query) ?? { impressions: 0, posWeighted: 0 };
      q.impressions += r.impressions;
      q.posWeighted += r.position * r.impressions;
      byQuery.set(r.query, q);
    } else if (priorSet.has(k)) {
      clicksPrior += r.clicks;
      imprPrior += r.impressions;
      expectedClicksPrior += expected;
    }
  }

  const scale = priorSet.size > 0 ? recentWeeks / priorSet.size : 0;
  const clicksPrior4w = clicksPrior * scale;
  const imprPrior4w = imprPrior * scale;

  const decayRaw = window.comparable && clicksPrior4w > 0 ? (clicksPrior4w - clicksRecent) / clicksPrior4w : 0;
  const decay = clamp01(decayRaw) * Math.min(1, clicksPrior4w / GSC_SIGNAL_DEFAULTS.decayFullVolume);

  const ctrRecent = imprRecent > 0 ? clicksRecent / imprRecent : null;
  const ctrPrior = imprPrior > 0 ? clicksPrior / imprPrior : null;
  let ctrDrop = 0;
  if (window.comparable && expectedClicksRecent > 0 && expectedClicksPrior > 0 && clicksPrior > 0) {
    const perfRecent = clicksRecent / expectedClicksRecent;
    const perfPrior = clicksPrior / expectedClicksPrior;
    ctrDrop = clamp01(1 - perfRecent / perfPrior) * Math.min(1, clicksPrior4w / GSC_SIGNAL_DEFAULTS.ctrFullClicks);
  }

  const strikingQueries: StrikingQuery[] = [];
  let proximityImpr = 0;
  for (const [query, q] of byQuery) {
    if (q.impressions <= 0) continue;
    const position = q.posWeighted / q.impressions;
    if (window.recentComplete && position >= minPos && position <= maxPos && q.impressions >= minImpr) {
      strikingQueries.push({ query, position: round(position, 1), impressions: q.impressions });
      const proximity = 1 - 0.5 * ((position - minPos) / (maxPos - minPos));
      proximityImpr += q.impressions * proximity;
    }
  }
  strikingQueries.sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query));
  const strikingScore = 1 - Math.exp(-proximityImpr / GSC_SIGNAL_DEFAULTS.strikingSaturation);

  return {
    weeks: weeks.length,
    comparable: window.comparable,
    clicksRecent4w: clicksRecent,
    clicksPrior8wAvg: round(clicksPrior4w, 2),
    impressionsRecent4w: imprRecent,
    impressionsPrior8wAvg: round(imprPrior4w, 2),
    decay: round(decay),
    strikingQueries,
    strikingScore: round(strikingScore),
    ctrDrop: round(ctrDrop),
    ctrRecent: ctrRecent === null ? null : round(ctrRecent, 5),
    ctrPrior: ctrPrior === null ? null : round(ctrPrior, 5),
    positionRecent: imprRecent > 0 ? round(posWeightedRecent / imprRecent, 1) : null,
  };
}

/** Load GSC rows for a workspace (optionally a subset of pages) and compute signals per pageId. */
export async function loadGscSignals(
  db: Db,
  workspaceId: string,
  opts: { source?: GscSource; pageIds?: string[] } & GscSignalOptions = {},
): Promise<Map<string, GscPageSignals>> {
  const source = opts.source ?? "fixture_replay";
  const conds = [currentSearchRows(workspaceId), eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, source)];
  if (opts.pageIds) {
    if (opts.pageIds.length === 0) return new Map();
    conds.push(inArray(gscMetrics.pageId, opts.pageIds));
  }
  const rows = await db
    .select({
      pageId: gscMetrics.pageId,
      query: gscMetrics.query,
      date: gscMetrics.date,
      clicks: gscMetrics.clicks,
      impressions: gscMetrics.impressions,
      position: gscMetrics.position,
    })
    .from(gscMetrics)
    .where(and(...conds));

  const byPage = new Map<string, GscRowLite[]>();
  for (const r of rows) {
    const list = byPage.get(r.pageId) ?? [];
    list.push(r);
    byPage.set(r.pageId, list);
  }
  const out = new Map<string, GscPageSignals>();
  const lastWeek = opts.lastWeek ?? await lastSearchWeek(db, workspaceId, source);
  for (const [pageId, list] of byPage) out.set(pageId, computeGscSignals(list, { ...opts, lastWeek }));
  return out;
}
