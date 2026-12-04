import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { brandProfiles, gscMetrics, pages, workspaces } from "../db/schema.js";
import { expectedCtr, positionForCtr } from "./metrics.js";

/**
 * GSC "Fixture Replay" dataset (spec §2.6).
 *
 * This is the ONE synthetic dataset in the system, and it is labelled as such everywhere
 * (`gsc_metrics.source = 'fixture_replay'`, shown as "Fixture Replay" in the UI). It exists so the
 * prioritizer can be exercised end-to-end without Search Console OAuth. It is:
 *  - mapped to the real crawled blog URLs (one series per real page),
 *  - built from queries derived from that page's real title / H1 / slug / H2-H3 headings (no invented brands or topics),
 *  - fully deterministic: a seeded PRNG keyed on sha256(seed + "|" + url), so re-seeding reproduces identical rows,
 *  - clipped to the page's real publish date (no history before a post existed).
 *
 * Archetypes (assigned deterministically per URL; weights below):
 *  - decaying (28%):          was ranking well (pos ~3–10); over the last 6 weeks clicks fall by 30–70%
 *                             (impressions shrink ~40% of that, the rest is rankings slipping — CTR stays consistent with position).
 *  - striking_distance (24%): avg position 8–20 with solid impressions; flat trend. Classic "almost on page 1" upside.
 *  - ctr_drop (16%):          impressions and position stable, CTR falls 35–60% over the last 6 weeks
 *                             (answer boxes / AI Overviews absorbing clicks — the AEO symptom).
 *  - stable (18%):            noise only, positions spread 3–40.
 *  - growing (14%):           impressions rise 40–100% and positions improve over the window.
 *                             Posts younger than 10 weeks are always "growing" (new content ramps; it cannot "decay" yet).
 *
 * Magnitudes target a small B2B SaaS blog: 50–3,000 impressions / week / query, positions 2–40,
 * CTR from the shared position curve (`expectedCtr`) with ±20% per-query SERP variance.
 */

export const GSC_ARCHETYPES = ["decaying", "striking_distance", "ctr_drop", "stable", "growing"] as const;
export type GscArchetype = (typeof GSC_ARCHETYPES)[number];

const ARCHETYPE_WEIGHTS: ReadonlyArray<readonly [GscArchetype, number]> = [
  ["decaying", 0.28],
  ["striking_distance", 0.24],
  ["ctr_drop", 0.16],
  ["stable", 0.18],
  ["growing", 0.14],
];

/** Weeks over which decay / CTR-drop archetypes ramp down (ending at the latest week). */
const TREND_WEEKS = 6;
/** Pages with less history than this are always "growing". */
const NEW_PAGE_WEEKS = 10;
const MIN_QUERIES = 3;
const MAX_QUERIES = 6;
const MAX_QUERY_WORDS = 10;
const MAX_QUESTION_WORDS = 12;

export interface FixturePageInput {
  url: string;
  path: string;
  title: string;
  h1: string;
  /** H2/H3 heading texts from the crawled sections. */
  headings: string[];
  publishedAt?: Date | string | null;
}

export interface FixtureOptions {
  seed: string;
  weeks: number;
  /** Reference "today"; the series ends at the last complete week before it. */
  endDate: Date;
  /** Brand terms: queries containing them are only used when there are not enough non-branded ones. */
  excludeTerms?: string[];
  /** Test hook: force an archetype instead of the hash-based assignment. */
  archetype?: GscArchetype;
}

export interface FixtureRow {
  url: string;
  query: string;
  /** Week start (Monday), "YYYY-MM-DD". */
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface PageFixture {
  url: string;
  archetype: GscArchetype;
  queries: string[];
  rows: FixtureRow[];
}

/* ------------------------------------------------------------------ */
/* Seeded PRNG                                                         */
/* ------------------------------------------------------------------ */

/** sfc32 seeded from sha256(seed). Deterministic across runs and platforms. */
export function createRng(seed: string): () => number {
  const h = createHash("sha256").update(seed).digest();
  let a = h.readUInt32LE(0);
  let b = h.readUInt32LE(4);
  let c = h.readUInt32LE(8);
  let d = h.readUInt32LE(12);
  const next = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 12; i++) next(); // warm-up
  return next;
}

const uniform = (rng: () => number, lo: number, hi: number): number => lo + (hi - lo) * rng();
const logUniform = (rng: () => number, lo: number, hi: number): number =>
  Math.exp(uniform(rng, Math.log(lo), Math.log(hi)));
/** Approximately standard normal (Irwin–Hall, 4 draws). */
const gauss = (rng: () => number): number => (rng() + rng() + rng() + rng() - 2) * Math.sqrt(3);
/** Probabilistic rounding keeps small expected click counts unbiased. */
const stochasticRound = (rng: () => number, x: number): number => {
  const f = Math.floor(x);
  return f + (rng() < x - f ? 1 : 0);
};

function pickArchetype(r: number): GscArchetype {
  let acc = 0;
  for (const [a, w] of ARCHETYPE_WEIGHTS) {
    acc += w;
    if (r < acc) return a;
  }
  return "stable";
}

/* ------------------------------------------------------------------ */
/* Week grid                                                           */
/* ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;

function mondayOf(d: Date): Date {
  const utc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dow = (new Date(utc).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(utc - dow * DAY_MS);
}

/** `weeks` Monday dates (oldest first) ending at the last complete week before `endDate`. */
export function weekStarts(endDate: Date, weeks: number): string[] {
  const lastComplete = mondayOf(new Date(endDate.getTime() - 7 * DAY_MS));
  const out: string[] = [];
  for (let i = weeks - 1; i >= 0; i--) out.push(new Date(lastComplete.getTime() - i * 7 * DAY_MS).toISOString().slice(0, 10));
  return out;
}

/* ------------------------------------------------------------------ */
/* Query derivation (from the real page text)                           */
/* ------------------------------------------------------------------ */

const MONTH_WORDS =
  "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";
const BOILERPLATE_HEADING =
  /^(faqs?|frequently asked questions|conclusion|final thoughts|summary|key takeaways|takeaways|table of contents|contents|introduction|intro|overview|related|references|sources|next steps|tl;?dr|about the author|share|wrapping up|bottom line|the bottom line)\b/;
const QUERY_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "it", "its", "you", "your",
  "how", "what", "why", "when", "which", "who", "do", "does", "can", "should", "vs", "by", "from", "at", "as",
  "this", "that", "be", "best", "top", "guide", "complete",
]);

/**
 * Turn a title / heading into a search-query-like phrase: drop brand suffixes ("… | Brand"),
 * keep the head clause before ":" / " - " when it carries ≥2 content words, strip dates
 * ("December 2026", "(Dec 2026)"), leading list counts ("6 …"), and punctuation; lowercase.
 */
export function toQueryPhrase(text: string): string {
  let t = text.split(/\s[|–—]\s|\s-\s/)[0] ?? "";
  const colon = t.split(":");
  if (colon.length > 1 && contentWordCount(colon[0] ?? "") >= 2) t = colon[0] ?? t;
  t = t.toLowerCase();
  t = t.replace(/[“”"()[\]{}]/g, " ");
  t = t.replace(new RegExp(`\\b(${MONTH_WORDS})\\b\\.?`, "g"), " ");
  t = t.replace(/\b(19|20)\d{2}\b/g, " ");
  t = t.replace(/[?!:;,]/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  t = t.replace(/^\d+\s+/, "");
  t = t.replace(/\s+(for|in|of|and|to|with|on|the|a)$/g, "");
  return t.trim();
}

function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9.'+&-]+/).filter(Boolean);
}

function contentWordCount(s: string): number {
  return words(s).filter((w) => !QUERY_STOPWORDS.has(w) && !/^\d+$/.test(w)).length;
}

function jaccard(a: string, b: string): number {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function containsTerm(q: string, terms: string[]): boolean {
  const collapsed = q.replace(/[^a-z0-9]/g, "");
  return terms.some((t) => {
    const c = t.toLowerCase().replace(/[^a-z0-9]/g, "");
    return c.length >= 3 && collapsed.includes(c);
  });
}

/** Slug of the last path segment as words ("/blogs/track-ai-visibility-tools" → "track ai visibility tools"). */
export function slugPhrase(path: string): string {
  const seg = path.split("/").filter(Boolean).at(-1) ?? "";
  return toQueryPhrase(decodeURIComponent(seg).replace(/[-_]+/g, " "));
}

/**
 * Candidate queries for a page, all derived from its real text. Order: slug (head term), H1, title,
 * then H2/H3 headings in a seeded shuffle. Non-branded candidates come before branded ones.
 */
export function deriveFixtureQueries(page: FixturePageInput, rng: () => number, excludeTerms: string[] = []): string[] {
  const head = [slugPhrase(page.path), toQueryPhrase(page.h1), toQueryPhrase(page.title)];
  const headings = page.headings
    .map((h) => {
      const isQuestion = h.trim().endsWith("?");
      return { q: toQueryPhrase(h), isQuestion };
    })
    .filter(({ q, isQuestion }) => {
      const n = words(q).length;
      return (
        !BOILERPLATE_HEADING.test(q) &&
        contentWordCount(q) >= 2 &&
        n <= (isQuestion ? MAX_QUESTION_WORDS : MAX_QUERY_WORDS)
      );
    })
    .map(({ q }) => q);
  // Fisher–Yates with the page's seeded rng.
  for (let i = headings.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [headings[i], headings[j]] = [headings[j]!, headings[i]!];
  }
  const candidates = [...head, ...headings].filter((q) => q.length >= 3 && contentWordCount(q) >= 1 && words(q).length <= MAX_QUESTION_WORDS);
  const unique: string[] = [];
  for (const q of candidates) if (!unique.some((u) => jaccard(u, q) >= 0.75)) unique.push(q);
  const nonBranded = unique.filter((q) => !containsTerm(q, excludeTerms));
  const branded = unique.filter((q) => containsTerm(q, excludeTerms));
  return [...nonBranded, ...branded];
}

/* ------------------------------------------------------------------ */
/* Series generation                                                   */
/* ------------------------------------------------------------------ */

interface QueryParams {
  query: string;
  baseImpressions: number;
  basePosition: number;
  /** Target position at the end of the window (growing only). */
  endPosition: number;
  ctrFactor: number;
  /** Per-query depth of the decay / CTR drop at the last week. */
  depth: number;
  growth: number;
}

function queryParams(archetype: GscArchetype, isHead: boolean, isNew: boolean, pageDepth: number, rng: () => number, query: string): QueryParams {
  let baseImpressions = isHead ? logUniform(rng, 400, 3000) : logUniform(rng, 50, 900);
  let basePosition: number;
  let endPosition: number;
  let growth = 0;
  switch (archetype) {
    case "decaying":
      basePosition = isHead ? uniform(rng, 2.5, 7) : uniform(rng, 3.5, 10);
      break;
    case "striking_distance":
      basePosition = isHead ? uniform(rng, 8.5, 15) : uniform(rng, 9, 19);
      baseImpressions = isHead ? logUniform(rng, 600, 3000) : logUniform(rng, 180, 1400);
      break;
    case "ctr_drop":
      basePosition = isHead ? uniform(rng, 1.8, 5) : uniform(rng, 2.5, 8);
      break;
    case "stable":
      basePosition = logUniform(rng, 3, 40);
      break;
    case "growing":
      basePosition = uniform(rng, 12, 35);
      growth = isNew ? uniform(rng, 1.5, 2.5) : uniform(rng, 0.4, 1.0);
      if (isNew) baseImpressions *= 0.35;
      break;
  }
  endPosition = archetype === "growing" ? basePosition * uniform(rng, 0.45, 0.7) : basePosition;
  return {
    query,
    baseImpressions,
    basePosition,
    endPosition,
    ctrFactor: uniform(rng, 0.8, 1.2),
    depth: Math.min(0.75, Math.max(0.25, pageDepth + uniform(rng, -0.05, 0.05))),
    growth,
  };
}

function toDate(d: Date | string | null | undefined): Date | null {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x;
}

/** Deterministic fixture for one page. Pure: same (page, seed, weeks, endDate) → identical output. */
export function generatePageFixture(page: FixturePageInput, opts: FixtureOptions): PageFixture {
  const rng = createRng(`${opts.seed}|${page.url}`);
  const grid = weekStarts(opts.endDate, opts.weeks);

  const published = toDate(page.publishedAt);
  const publishedMonday = published ? mondayOf(published).toISOString().slice(0, 10) : null;
  const firstIdx = publishedMonday ? grid.findIndex((w) => w >= publishedMonday) : 0;
  const startIdx = firstIdx === -1 ? grid.length : firstIdx;
  const historyWeeks = grid.length - startIdx;
  const isNew = historyWeeks < NEW_PAGE_WEEKS;

  const hashed = pickArchetype(rng());
  const archetype: GscArchetype = opts.archetype ?? (isNew ? "growing" : hashed);
  const pageDepth =
    archetype === "decaying" ? uniform(rng, 0.3, 0.7) : archetype === "ctr_drop" ? uniform(rng, 0.35, 0.6) : 0;
  const nQueries = MIN_QUERIES + Math.floor(rng() * (MAX_QUERIES - MIN_QUERIES + 1));
  const queries = deriveFixtureQueries(page, rng, opts.excludeTerms ?? []).slice(0, nQueries);
  const params = queries.map((q, i) => queryParams(archetype, i === 0, isNew, pageDepth, rng, q));

  const rows: FixtureRow[] = [];
  const last = grid.length - 1;
  for (let w = startIdx; w <= last; w++) {
    const date = grid[w]!;
    // Trend progress for decay / CTR drop: 0 before the last TREND_WEEKS weeks, ramps to 1 at the latest week.
    const p = Math.min(1, Math.max(0, (w - (last - TREND_WEEKS)) / TREND_WEEKS));
    // Growth progress across the page's own history.
    const g = last > startIdx ? (w - startIdx) / (last - startIdx) : 1;

    for (const q of params) {
      let imprMult = 1;
      let position = q.basePosition;
      let ctrMult = 1;
      switch (archetype) {
        case "decaying": {
          const clickMult = 1 - q.depth * p;
          imprMult = 1 - 0.4 * q.depth * p;
          // Rankings slip just enough that position-curve CTR explains the remaining click loss.
          position = positionForCtr(expectedCtr(q.basePosition) * (clickMult / imprMult));
          break;
        }
        case "ctr_drop":
          ctrMult = 1 - q.depth * p;
          break;
        case "growing":
          imprMult = 1 + q.growth * g;
          position = q.basePosition + (q.endPosition - q.basePosition) * g;
          break;
        case "striking_distance":
        case "stable":
          break;
      }
      const impressions = Math.max(1, Math.round(q.baseImpressions * imprMult * (1 + 0.08 * gauss(rng))));
      // Relative jitter: ±~0.1 at #2, ±~0.5 at #10 — absolute jitter would make top-3 CTR swing wildly week to week.
      const pos = Math.min(60, Math.max(1, position * (1 + 0.05 * gauss(rng))));
      const ctr = Math.min(0.6, Math.max(0, expectedCtr(pos) * q.ctrFactor * ctrMult * (1 + 0.1 * gauss(rng))));
      const clicks = Math.min(impressions, stochasticRound(rng, impressions * ctr));
      rows.push({
        url: page.url,
        query: q.query,
        date,
        clicks,
        impressions,
        ctr: Number((clicks / impressions).toFixed(5)),
        position: Number(pos.toFixed(1)),
      });
    }
  }
  return { url: page.url, archetype, queries, rows };
}

/* ------------------------------------------------------------------ */
/* DB seeding                                                          */
/* ------------------------------------------------------------------ */

export const DEFAULT_FIXTURE_SEED = "maintouch-gsc-fixture-v1";

export interface SeedGscFixtureResult {
  rows: number;
  pages: number;
  archetypes: Record<GscArchetype, number>;
  weeks: string[];
}

/**
 * Replace the workspace's `fixture_replay` GSC rows with a fresh deterministic dataset generated from
 * the crawled blog pages. Never touches `live_oauth` rows.
 */
export async function seedGscFixture(
  db: Db,
  workspaceId: string,
  opts: { weeks?: number; seed?: string; endDate?: Date } = {},
): Promise<SeedGscFixtureResult> {
  const weeks = opts.weeks ?? 16;
  const seed = opts.seed ?? DEFAULT_FIXTURE_SEED;
  const endDate = opts.endDate ?? new Date();

  const [ws] = await db.select({ siteUrl: workspaces.siteUrl, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) throw new Error(`seedGscFixture: workspace ${workspaceId} not found`);
  const [profileRow] = await db
    .select({ profile: brandProfiles.profile })
    .from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)))
    .orderBy(desc(brandProfiles.version))
    .limit(1);
  const host = new URL(ws.siteUrl).hostname.replace(/^www\./, "");
  const excludeTerms = [host.split(".")[0] ?? "", ws.name, profileRow?.profile.brandName ?? ""].filter((t) => t.length >= 3);

  const blogPages = await db
    .select({
      id: pages.id,
      url: pages.url,
      path: pages.path,
      title: pages.title,
      h1: pages.h1,
      sections: pages.sections,
      publishedAt: pages.publishedAt,
    })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.pageType, "blog")))
    .orderBy(pages.url);

  const archetypes: Record<GscArchetype, number> = { decaying: 0, striking_distance: 0, ctr_drop: 0, stable: 0, growing: 0 };
  const inserts: (typeof gscMetrics.$inferInsert)[] = [];
  for (const p of blogPages) {
    const fx = generatePageFixture(
      {
        url: p.url,
        path: p.path,
        title: p.title,
        h1: p.h1,
        headings: p.sections.filter((s) => s.level >= 2 && s.level <= 3 && s.heading.trim()).map((s) => s.heading),
        publishedAt: p.publishedAt,
      },
      { seed, weeks, endDate, excludeTerms },
    );
    archetypes[fx.archetype]++;
    for (const r of fx.rows) {
      inserts.push({
        workspaceId,
        pageId: p.id,
        url: r.url,
        query: r.query,
        date: r.date,
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
        position: r.position,
        source: "fixture_replay",
      });
    }
  }

  await db.transaction(async (tx) => {
    await tx.delete(gscMetrics).where(and(eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, "fixture_replay")));
    for (let i = 0; i < inserts.length; i += 1000) await tx.insert(gscMetrics).values(inserts.slice(i, i + 1000));
  });

  return { rows: inserts.length, pages: blogPages.length, archetypes, weeks: weekStarts(endDate, weeks) };
}
