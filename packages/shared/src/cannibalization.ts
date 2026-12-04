/**
 * Keyword / topic cannibalization checks (product spec §2.3).
 *
 * Scoring: score = max(trigramSimilarity, tokenOverlap), with two guards that remove the dominant false
 * positives seen on real blog headings:
 *   1. At least one shared content token (stopword-stripped, singularized) is required. Without it,
 *      trigram similarity is driven by template words ("What is AEO?" vs "What is SEO?" = 0.6 trigram,
 *      zero shared topic words).
 *   2. Generic headings ("FAQ", "Key takeaways", "Conclusion", "Next steps", ...) are never candidates or
 *      matches — every article has them.
 *
 * Default thresholds (tuned against maintouch.com-style titles in cannibalization.test.ts):
 *   warn  ≥ 0.45 — e.g. "What is answer engine optimization?" vs title "What Is Answer Engine Optimization
 *                  (AEO)? The Complete Guide" (trigram 0.60, tokens 0.50)
 *   block ≥ 0.70 — near-duplicates, e.g. the same question vs that page's slug/heading.
 */
import type { CannibalizationConflict } from "./schemas.js";
import { extractHeadings, normalizeForMatch, tokenize, urlKey } from "./text.js";

/* ------------------------------------------------------------------ */
/* Similarity primitives                                               */
/* ------------------------------------------------------------------ */

/**
 * pg_trgm-compatible trigram set: lowercase; words = runs of alphanumerics; each word padded with two leading
 * spaces and one trailing space ("  word "); all 3-grams of each padded word, as a set.
 */
export function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const word of s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const chars = Array.from(`  ${word} `);
    for (let i = 0; i + 3 <= chars.length; i++) out.add(chars.slice(i, i + 3).join(""));
  }
  return out;
}

/** |A∩B| / |A∪B| over trigrams() — equals Postgres pg_trgm similarity(a, b) (0 when either side is empty). */
export function trigramSimilarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Jaccard overlap of tokenize() sets (stopwords removed, singularized). 0 when either side has no tokens. */
export function tokenOverlap(a: string, b: string): number {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

function sharesToken(a: string, b: string): boolean {
  const B = new Set(tokenize(b));
  return tokenize(a).some((t) => B.has(t));
}

/* ------------------------------------------------------------------ */
/* Generic headings                                                    */
/* ------------------------------------------------------------------ */

const GENERIC_TOKENS = new Set(
  (
    "faq faqs frequently asked question conclusion summary takeaway key introduction intro overview final thought " +
    "wrap tl dr tldr table content next step related reading read article resource further bottom line appendix " +
    "reference source learn bonus closing recap"
  ).split(" "),
);

/** True for boilerplate headings every article has ("FAQs", "Key takeaways", "Conclusion", "Table of contents"). */
export function isGenericHeading(text: string): boolean {
  const toks = tokenize(text);
  return toks.length === 0 || toks.every((t) => GENERIC_TOKENS.has(t));
}

/* ------------------------------------------------------------------ */
/* Cross-page conflicts                                                */
/* ------------------------------------------------------------------ */

export interface CannibalizationPage {
  url: string;
  title: string;
  h1: string;
  path: string;
  headings: string[];
  keywords?: string[];
}

export interface CannibalizationOptions {
  warnThreshold?: number;
  blockThreshold?: number;
}

export const DEFAULT_WARN_THRESHOLD = 0.45;
export const DEFAULT_BLOCK_THRESHOLD = 0.7;
export const DEFAULT_CLUSTER_THRESHOLD = 0.6;

/** Last non-empty path segment with hyphens/underscores → spaces ("/blogs/what-is-aeo/" → "what is aeo"). */
export function slugText(path: string): string {
  const seg = path.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? "";
  let decoded = seg;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    // keep raw segment
  }
  return decoded.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[-_+]+/g, " ").trim();
}

type MatchField = CannibalizationConflict["matchedField"];

function pageFields(p: CannibalizationPage): { field: MatchField; text: string }[] {
  const fields: { field: MatchField; text: string }[] = [
    { field: "title", text: p.title },
    { field: "h1", text: p.h1 },
    { field: "slug", text: slugText(p.path) },
    ...p.headings.map((text) => ({ field: "heading" as const, text })),
    ...(p.keywords ?? []).map((text) => ({ field: "keyword" as const, text })),
  ];
  return fields.filter((f) => f.text.trim() && !isGenericHeading(f.text));
}

/** Minimum shared content tokens before token-overlap may drive the score (see score()). */
export const MIN_SHARED_TOKENS_FOR_OVERLAP = 2;

function sharedTokenCount(a: string, b: string): number {
  const B = new Set(tokenize(b));
  return new Set(tokenize(a).filter((t) => B.has(t))).size;
}

/**
 * max(trigram, Jaccard) — but Jaccard only counts when the strings share ≥ 2 content tokens. Round-1 eval on the
 * real maintouch.com corpus showed single-token matches ("how to do seo yourself" vs heading "What Is SEO" →
 * Jaccard {seo}/{seo} = 1.0) produced block-level false positives; trigram similarity still covers those cases.
 */
function score(a: string, b: string): { similarity: number; tokenOverlap: number; score: number } | null {
  if (!sharesToken(a, b)) return null;
  const similarity = trigramSimilarity(a, b);
  const overlap = tokenOverlap(a, b);
  const effectiveOverlap = sharedTokenCount(a, b) >= MIN_SHARED_TOKENS_FOR_OVERLAP ? overlap : 0;
  return { similarity, tokenOverlap: overlap, score: Math.max(similarity, effectiveOverlap) };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Compare each candidate (a new H2/H3 heading or target keyword) against every OTHER page's title, h1, slug,
 * headings and keywords. Self (selfUrl, www/trailing-slash-insensitive) is skipped. One conflict per
 * (candidate, competingUrl) — the strongest — sorted by max(similarity, tokenOverlap) desc, then similarity desc.
 */
export function findCannibalization(
  candidates: string[],
  selfUrl: string,
  corpus: CannibalizationPage[],
  opts: CannibalizationOptions = {},
): CannibalizationConflict[] {
  const warn = opts.warnThreshold ?? DEFAULT_WARN_THRESHOLD;
  const block = opts.blockThreshold ?? DEFAULT_BLOCK_THRESHOLD;
  const self = urlKey(selfUrl, selfUrl);
  const best = new Map<string, { conflict: CannibalizationConflict; score: number }>();
  const uniqueCandidates = [...new Map(candidates.map((c) => [normalizeForMatch(c), c.trim()])).values()];
  for (const candidate of uniqueCandidates) {
    if (!candidate || isGenericHeading(candidate)) continue;
    for (const page of corpus) {
      if (urlKey(page.url, page.url) === self) continue;
      for (const { field, text } of pageFields(page)) {
        const s = score(candidate, text);
        if (!s || s.score < warn) continue;
        const key = `${normalizeForMatch(candidate)}\u0000${page.url}`;
        const prev = best.get(key);
        if (prev && (prev.score > s.score || (prev.score === s.score && prev.conflict.similarity >= s.similarity))) continue;
        best.set(key, {
          score: s.score,
          conflict: {
            candidate,
            competingUrl: page.url,
            matchedField: field,
            matchedText: text,
            similarity: round(s.similarity),
            tokenOverlap: round(s.tokenOverlap),
            severity: s.score >= block ? "block" : "warn",
          },
        });
      }
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.conflict.similarity - a.conflict.similarity ||
        a.conflict.competingUrl.localeCompare(b.conflict.competingUrl) ||
        a.conflict.candidate.localeCompare(b.conflict.candidate),
    )
    .map((x) => x.conflict);
}

/** Headings (text) present in proposedText but not in originalText, compared via normalizeForMatch (punctuation-insensitive). */
export function newHeadingsIntroduced(originalText: string, proposedText: string): string[] {
  const key = (t: string) => normalizeForMatch(t).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const before = new Set(extractHeadings(originalText).map((h) => key(h.text)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of extractHeadings(proposedText)) {
    const k = key(h.text);
    if (!k || before.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(h.text);
  }
  return out;
}

/**
 * Page-vs-page clusters must also share this much vocabulary: "What is an SEO funnel?" vs "What is a sales
 * funnel?" reaches trigram 0.61 on the shared "What is a… funnel" template but only 0.33 token overlap.
 */
export const CLUSTER_MIN_TOKEN_OVERLAP = 0.4;

/**
 * Page-vs-page clusters for prioritizer dedupe: pages are linked when any of their title / h1 / slug pairs
 * scores ≥ threshold (default 0.6, same scoring + guards as findCannibalization) with token overlap
 * ≥ CLUSTER_MIN_TOKEN_OVERLAP; clusters are connected components with ≥ 2 pages. `reason` lists the strongest links.
 */
export function findPageClusters(
  pages: CannibalizationPage[],
  threshold = DEFAULT_CLUSTER_THRESHOLD,
): { urls: string[]; reason: string }[] {
  const parent = pages.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    let c = i;
    while (parent[c] !== r) {
      const next = parent[c]!;
      parent[c] = r;
      c = next;
    }
    return r;
  };
  const edges: { a: number; b: number; score: number; text: string }[] = [];
  // Precompute token + trigram sets once per field, and only compare page pairs that share a content token
  // (cluster links require token overlap ≥ CLUSTER_MIN_TOKEN_OVERLAP > 0). Same scores as score(), ~O(pairs sharing a token)
  // instead of O(pages²) string re-tokenisation (was ~1.4 s on the 207-page maintouch.com crawl).
  type PreField = { field: "title" | "h1" | "slug"; text: string; tokens: Set<string>; grams: Set<string> };
  const fields: PreField[][] = pages.map((p) =>
    (
      [
        ["title", p.title],
        ["h1", p.h1],
        ["slug", slugText(p.path)],
      ] as const
    )
      .filter(([, t]) => t.trim() && !isGenericHeading(t))
      .map(([field, text]) => ({ field, text, tokens: new Set(tokenize(text)), grams: trigrams(text) })),
  );
  const keys = pages.map((p) => urlKey(p.url, p.url));
  const byToken = new Map<string, number[]>();
  fields.forEach((fs, i) => {
    const toks = new Set(fs.flatMap((f) => [...f.tokens]));
    for (const t of toks) byToken.set(t, [...(byToken.get(t) ?? []), i]);
  });
  const pairs = new Set<number>();
  for (const members of byToken.values()) {
    for (let x = 0; x < members.length; x++) {
      for (let y = x + 1; y < members.length; y++) pairs.add(members[x]! * pages.length + members[y]!);
    }
  }
  const jaccard = (A: Set<string>, B: Set<string>): { inter: number; j: number } => {
    if (A.size === 0 || B.size === 0) return { inter: 0, j: 0 };
    let inter = 0;
    for (const t of A) if (B.has(t)) inter++;
    return { inter, j: inter / (A.size + B.size - inter) };
  };
  for (const pair of [...pairs].sort((x, y) => x - y)) {
    const a = Math.floor(pair / pages.length);
    const b = pair % pages.length;
    if (keys[a] === keys[b]) continue;
    let top: { score: number; text: string } | null = null;
    for (const fa of fields[a]!) {
      for (const fb of fields[b]!) {
        const tok = jaccard(fa.tokens, fb.tokens);
        if (tok.inter === 0) continue; // score() returns null without a shared token
        const similarity = jaccard(fa.grams, fb.grams).j;
        const sc = Math.max(similarity, tok.inter >= MIN_SHARED_TOKENS_FOR_OVERLAP ? tok.j : 0);
        if (sc < threshold || tok.j < CLUSTER_MIN_TOKEN_OVERLAP) continue;
        if (top && top.score >= sc) continue;
        top = {
          score: sc,
          text: `${fa.field} "${fa.text}" ~ ${fb.field} "${fb.text}" (trigram ${similarity.toFixed(2)}, tokens ${tok.j.toFixed(2)})`,
        };
      }
    }
    if (top) {
      edges.push({ a, b, ...top });
      parent[find(a)] = find(b);
    }
  }
  const groups = new Map<number, number[]>();
  pages.forEach((_, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  });
  const out: { urls: string[]; reason: string }[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const set = new Set(members);
    const reasons = edges
      .filter((e) => set.has(e.a))
      .sort((x, y) => y.score - x.score)
      .slice(0, 3)
      .map((e) => e.text);
    out.push({ urls: members.map((i) => pages[i]!.url).sort(), reason: reasons.join("; ") });
  }
  return out.sort((x, y) => y.urls.length - x.urls.length || x.urls[0]!.localeCompare(y.urls[0]!));
}
