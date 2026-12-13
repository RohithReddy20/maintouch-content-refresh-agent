import { slugText, tokenize, tokenOverlap, trigramSimilarity, type PriorityBreakdown } from "@maintouch/shared";
import type { GscPageSignals, StrikingQuery } from "../gsc/metrics.js";

/**
 * Refresh priority = weighted sum of four 0..1 components (so `total` is also 0..1):
 *
 *  - gscDecay 0.35          max(click decay, position-adjusted CTR drop). Realised traffic loss is the most direct ROI
 *                           signal for a *refresh* (recovering decaying content is more reliable than creating new
 *                           rankings), so it gets the largest weight. max() rather than a sum because a CTR drop at
 *                           stable impressions also shows up as click decay — summing would double count it.
 *  - aeoGap 0.30            max over prompts of relevance × (1 − brand mention rate across engines). The product wedge:
 *                           pages that topically answer high-intent buyer prompts where AI engines don't mention the
 *                           brand. Slightly below GSC because relevance is lexical (title/H1/slug/headings) and thus
 *                           noisier than measured clicks.
 *  - strikingDistance 0.20  opportunity: queries averaging position 8–20 with real impressions. Upside, but speculative
 *                           (a refresh doesn't guarantee page 1), so weighted below realised loss.
 *  - staleness 0.15         age since last modification (+ a bump for an outdated year in the title/H1). A weak prior on
 *                           its own — old pages can be fine — but outdated years are a concrete, visible fix.
 */
export const PRIORITY_WEIGHTS = {
  gscDecay: 0.35,
  aeoGap: 0.3,
  strikingDistance: 0.2,
  staleness: 0.15,
} as const;
export type PriorityWeights = { -readonly [K in keyof typeof PRIORITY_WEIGHTS]: number };

/** Prompts below this relevance are not considered answerable by the page (noise floor for lexical matching). */
export const MIN_AEO_RELEVANCE = 0.2;
/** Staleness added when the title/H1 references a year older than the current year. */
export const STALE_YEAR_BUMP = 0.4;
/** Staleness used when the page exposes neither a published nor a modified date. */
export const UNKNOWN_AGE_STALENESS = 0;

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const r4 = (x: number): number => Number(x.toFixed(4));

/* ------------------------------------------------------------------ */
/* AEO relevance                                                       */
/* ------------------------------------------------------------------ */

export interface RelevancePage {
  title: string;
  h1: string;
  /** H2/H3 heading texts. */
  headings: string[];
  path: string;
}

export interface RelevanceOptions {
  /** Token weight (e.g. IDF over the site's titles) so generic words like "seo" or "guide" count less. Default 1. */
  idf?: (token: string) => number;
}

/**
 * How well a page answers a prompt, 0..1:
 *   0.7 × coverage  — share of the prompt's (IDF-weighted) content tokens the page covers; a token in the
 *                     title/H1/slug counts fully, one only in an H2/H3 counts half;
 * + 0.3 × best single-field similarity — max(tokenOverlap, trigramSimilarity) of the prompt against the title,
 *                     H1, slug or any heading (catches a FAQ heading that is nearly the prompt itself).
 */
export function aeoRelevance(promptText: string, page: RelevancePage, opts: RelevanceOptions = {}): number {
  const promptTokens = [...new Set(tokenize(promptText))];
  if (promptTokens.length === 0) return 0;
  const slug = slugText(page.path);
  const primary = new Set(tokenize(`${page.title} ${page.h1} ${slug}`));
  const secondary = new Set(tokenize(page.headings.join(" ")));
  const weight = opts.idf ?? (() => 1);

  let covered = 0;
  let totalWeight = 0;
  for (const t of promptTokens) {
    const w = Math.max(0, weight(t));
    totalWeight += w;
    if (primary.has(t)) covered += w;
    else if (secondary.has(t)) covered += 0.5 * w;
  }
  const coverage = totalWeight > 0 ? covered / totalWeight : 0;

  let bestField = 0;
  for (const field of [page.title, page.h1, slug, ...page.headings]) {
    if (!field.trim()) continue;
    bestField = Math.max(bestField, tokenOverlap(promptText, field), trigramSimilarity(promptText, field));
  }
  return r4(clamp01(0.7 * coverage + 0.3 * bestField));
}

/** IDF over the pages' title/H1/slug token sets: ln(1 + N / (1 + df)). Unknown tokens get the maximum weight. */
export function buildIdf(pages: RelevancePage[]): (token: string) => number {
  const df = new Map<string, number>();
  for (const p of pages) {
    for (const t of new Set(tokenize(`${p.title} ${p.h1} ${slugText(p.path)}`))) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = pages.length;
  return (token) => Math.log(1 + n / (1 + (df.get(token) ?? 0)));
}

export interface AeoPromptSignal {
  promptId: string;
  text: string;
  /** Brand mention rate across all engines/runs for this prompt (0..1). */
  mentionRate: number;
}

export interface AeoMatch {
  promptId: string;
  text: string;
  relevance: number;
  mentionRate: number;
}

/** Prompts the page plausibly answers (relevance ≥ min), ordered by gap contribution relevance × (1 − mentionRate). */
export function matchAeoPrompts(
  prompts: AeoPromptSignal[],
  page: RelevancePage,
  opts: RelevanceOptions & { minRelevance?: number } = {},
): AeoMatch[] {
  const min = opts.minRelevance ?? MIN_AEO_RELEVANCE;
  return prompts
    .map((p) => ({ promptId: p.promptId, text: p.text, relevance: aeoRelevance(p.text, page, opts), mentionRate: p.mentionRate }))
    .filter((m) => m.relevance >= min)
    .sort((a, b) => b.relevance * (1 - b.mentionRate) - a.relevance * (1 - a.mentionRate) || b.relevance - a.relevance);
}

/** AEO gap = max over matched prompts of relevance × (1 − mentionRate). */
export function aeoGapScore(matches: AeoMatch[]): number {
  return r4(matches.reduce((m, x) => Math.max(m, x.relevance * (1 - clamp01(x.mentionRate))), 0));
}

/* ------------------------------------------------------------------ */
/* Staleness                                                           */
/* ------------------------------------------------------------------ */

export interface StalenessInput {
  title: string;
  h1: string;
  publishedAt?: Date | string | null;
  modifiedAt?: Date | string | null;
}

export interface StalenessResult {
  score: number;
  ageDays: number | null;
  /** Most recent year referenced in title/H1 when it is older than the current year. */
  staleYear: number | null;
}

function toDate(d: Date | string | null | undefined): Date | null {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x;
}

/** min(1, daysSince(modifiedAt ?? publishedAt) / 365) + 0.4 if the title/H1's latest year < current year (capped at 1). */
export function computeStaleness(page: StalenessInput, now: Date): StalenessResult {
  const ref = toDate(page.modifiedAt) ?? toDate(page.publishedAt);
  const ageDays = ref ? Math.max(0, Math.floor((now.getTime() - ref.getTime()) / 86_400_000)) : null;
  const base = ageDays === null ? UNKNOWN_AGE_STALENESS : Math.min(1, ageDays / 365);
  const years = [...`${page.title} ${page.h1}`.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((m) => Number(m[1]));
  const latest = years.length > 0 ? Math.max(...years) : null;
  const staleYear = latest !== null && latest < now.getUTCFullYear() ? latest : null;
  return { score: r4(clamp01(base + (staleYear !== null ? STALE_YEAR_BUMP : 0))), ageDays, staleYear };
}

/* ------------------------------------------------------------------ */
/* Score                                                               */
/* ------------------------------------------------------------------ */

export interface ScoreInput {
  gsc: Pick<GscPageSignals, "decay" | "ctrDrop" | "strikingScore" | "strikingQueries"> | null;
  /** Output of matchAeoPrompts (already filtered by relevance). */
  aeoMatches: AeoMatch[];
  /** 0..1 from computeStaleness. */
  staleness: number;
  exclusionReasons?: string[];
  weights?: Partial<PriorityWeights>;
  /** How many matched prompts / striking queries to keep in the breakdown (default 3 / 5). */
  maxMatches?: number;
  maxStrikingQueries?: number;
}

export function scoreCandidate(input: ScoreInput): PriorityBreakdown {
  const w: PriorityWeights = { ...PRIORITY_WEIGHTS, ...input.weights };
  const gscDecay = input.gsc ? clamp01(Math.max(input.gsc.decay, input.gsc.ctrDrop)) : 0;
  const strikingDistance = input.gsc ? clamp01(input.gsc.strikingScore) : 0;
  const aeoGap = aeoGapScore(input.aeoMatches);
  const staleness = clamp01(input.staleness);
  const total = w.gscDecay * gscDecay + w.strikingDistance * strikingDistance + w.aeoGap * aeoGap + w.staleness * staleness;
  const exclusionReasons = [...(input.exclusionReasons ?? [])];
  const striking: StrikingQuery[] = input.gsc?.strikingQueries ?? [];
  return {
    gscDecay: r4(gscDecay),
    ...(input.gsc && gscDecay > 0 ? { declineMetric: input.gsc.ctrDrop > input.gsc.decay ? "adjusted_ctr" : "clicks" } as const : {}),
    strikingDistance: r4(strikingDistance),
    aeoGap,
    staleness: r4(staleness),
    total: r4(total),
    matchedAeoPrompts: input.aeoMatches.slice(0, input.maxMatches ?? 3).map((m) => ({
      promptId: m.promptId,
      text: m.text,
      relevance: m.relevance,
      mentionRate: m.mentionRate,
    })),
    strikingQueries: striking.slice(0, input.maxStrikingQueries ?? 5).map((q) => ({ ...q })),
    excluded: exclusionReasons.length > 0,
    exclusionReasons,
  };
}
