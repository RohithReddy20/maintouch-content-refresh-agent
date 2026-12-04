/**
 * Deterministic invariant checker (product spec §2.4, all six invariants). Runs on every candidate draft
 * before the LLM judge. Every check names the offending hunk indices and the concrete thing that broke
 * (dropped link, banned phrase, locked anchor, ...), so reviewers and the rejection loop can act on it.
 */
import type { InvariantCheck, InvariantId, InvariantReport, ParsedPage, RefreshHunk } from "./schemas.js";
import { diffStats, findSlice, locateHunks, type HunkLocation, type LocateError } from "./hunks.js";
import {
  extractHeadings,
  extractMarkdownLinks,
  isInternalUrl,
  maskMarkdownCode,
  normalizeForMatch,
  normalizeUrl,
  normalizeWhitespace,
  stripMarkdown,
  urlKey,
} from "./text.js";

export interface InvariantContext {
  page: Pick<
    ParsedPage,
    "url" | "path" | "canonicalUrl" | "sections" | "internalLinks" | "locked" | "lockedSections" | "markdown"
  >;
  hunks: RefreshHunk[];
  /** e.g. "https://maintouch.com" */
  siteOrigin: string;
  /** Workspace-level locked page paths (AUTO_LOCKED_PATHS + profile.lockedPages). */
  lockedPaths: string[];
  /** Workspace/profile locked section anchors for this page (page.lockedSections is always added). */
  lockedAnchors: string[];
  /** Plain phrases (case-insensitive substring) or "/regex/flags" strings. */
  bannedClaims: string[];
  /** Internal URLs explicitly flagged dead (allowed to drop). */
  deadLinks?: string[];
  /** Max diff ratio (see diffStats); default 0.45. */
  diffBudget?: number;
  /**
   * Known-live internal URLs (the crawl). When provided, an internal link ADDED by a hunk must resolve to one of
   * these — link integrity covers both dropped links and newly invented/dead targets.
   */
  knownInternalUrls?: string[];
}

export const DEFAULT_DIFF_BUDGET = 0.45;
/** A single hunk may not replace more than this share of a section body … */
export const SECTION_REPLACE_LIMIT = 0.6;
/** … when the section body is longer than this many chars. */
export const SECTION_REPLACE_MIN_CHARS = 400;
export const RESERVED_ANCHORS = ["__meta", "__title", "__canonical", "__slug", "__frontmatter"] as const;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function preview(s: string, max = 70): string {
  const flat = normalizeWhitespace(s);
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function makeCheck(id: InvariantId, offending: Iterable<number>, problems: string[], okDetail: string, extraFail = false): InvariantCheck {
  const offendingHunks = [...new Set(offending)].sort((a, b) => a - b);
  const passed = offendingHunks.length === 0 && !extraFail;
  return { id, passed, details: passed ? okDetail : problems.join("; "), offendingHunks };
}

interface ResolvedLink {
  key: string;
  url: string;
  text: string;
}

/** Internal links in a Markdown fragment (fragment-only "#..." jump links are not counted as internal links). */
function internalLinksIn(md: string, pageUrl: string, siteOrigin: string): ResolvedLink[] {
  const out: ResolvedLink[] = [];
  for (const link of extractMarkdownLinks(md)) {
    if (link.href.startsWith("#")) continue;
    const url = normalizeUrl(link.href, pageUrl);
    if (!url || !isInternalUrl(url, siteOrigin)) continue;
    out.push({ key: urlKey(url, pageUrl), url, text: link.text });
  }
  return out;
}

function normPath(p: string, siteOrigin: string): string {
  const n = normalizeUrl(p.startsWith("/") || /^https?:/i.test(p) ? p : `/${p}`, siteOrigin);
  if (!n) return p.trim().toLowerCase();
  return n.replace(/^https?:\/\/[^/]+/i, "").replace(/\?.*$/, "").toLowerCase() || "/";
}

function countMatches(re: RegExp, s: string): number {
  return [...s.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].length;
}

/* ------------------------------------------------------------------ */
/* 1. internal_links_preserved                                         */
/* ------------------------------------------------------------------ */

function checkInternalLinks(ctx: InvariantContext): InvariantCheck {
  const { page, siteOrigin } = ctx;
  const dead = new Set((ctx.deadLinks ?? []).map((u) => urlKey(u, page.url)));
  const offending: number[] = [];
  const problems: string[] = [];
  const allowed: string[] = [];
  let checked = 0;
  ctx.hunks.forEach((h, i) => {
    const kept = new Set(internalLinksIn(h.proposedText, page.url, siteOrigin).map((l) => l.key));
    const seen = new Set<string>();
    for (const link of internalLinksIn(h.originalText, page.url, siteOrigin)) {
      if (seen.has(link.key)) continue;
      seen.add(link.key);
      checked++;
      if (kept.has(link.key)) continue;
      if (dead.has(link.key)) {
        allowed.push(`hunk ${i} removed dead link ${link.url}`);
        continue;
      }
      offending.push(i);
      problems.push(`hunk ${i} dropped internal link ${link.url} ("${preview(link.text, 50)}")`);
    }
  });
  let added = 0;
  if (ctx.knownInternalUrls) {
    const known = new Set(ctx.knownInternalUrls.map((u) => urlKey(u, page.url)));
    const selfKey = urlKey(page.url, page.url);
    ctx.hunks.forEach((h, i) => {
      const before = new Set(internalLinksIn(h.originalText, page.url, siteOrigin).map((l) => l.key));
      for (const link of internalLinksIn(h.proposedText, page.url, siteOrigin)) {
        if (before.has(link.key)) continue;
        added++;
        if (link.key === selfKey) {
          if (!offending.includes(i)) offending.push(i);
          problems.push(`hunk ${i} adds a self-link to the page being refreshed (${link.url})`);
        } else if (!known.has(link.key)) {
          if (!offending.includes(i)) offending.push(i);
          problems.push(`hunk ${i} adds internal link ${link.url} which is not a known live page (invented or dead URL)`);
        }
      }
    });
  }
  const ok =
    `${checked} internal link(s) in replaced text all preserved` +
    (ctx.knownInternalUrls ? `; ${added} added internal link(s) all resolve to live pages` : "") +
    (allowed.length ? ` (${allowed.join("; ")})` : "");
  return makeCheck("internal_links_preserved", offending, problems, ok);
}

/* ------------------------------------------------------------------ */
/* 2. url_canonical_unchanged                                          */
/* ------------------------------------------------------------------ */

const CANONICAL_PATTERNS: { label: string; re: RegExp }[] = [
  { label: '<link rel="canonical">', re: /<link\b[^>]*\brel\s*=\s*["']?canonical\b/gi },
  { label: "<meta> tag", re: /<meta\b/gi },
  { label: '"canonical:" front-matter line', re: /^[ \t]*canonical[ \t]*:/gim },
  { label: '"slug:" front-matter line', re: /^[ \t]*slug[ \t]*:/gim },
];

function checkCanonical(ctx: InvariantContext): InvariantCheck {
  const { page } = ctx;
  const offending: number[] = [];
  const problems: string[] = [];
  const reserved = new Set<string>(RESERVED_ANCHORS);
  ctx.hunks.forEach((h, i) => {
    if (reserved.has(h.anchor)) {
      offending.push(i);
      problems.push(`hunk ${i} targets reserved metadata anchor "${h.anchor}"`);
    }
    for (const { label, re } of CANONICAL_PATTERNS) {
      // Only newly introduced markup counts: a pre-existing code sample that shows a canonical tag is not a change.
      if (countMatches(re, h.proposedText) > countMatches(re, h.originalText)) {
        offending.push(i);
        problems.push(`hunk ${i} introduces ${label}`);
      }
    }
  });
  let pageProblem: string | null = null;
  if (page.canonicalUrl.trim()) {
    const canonical = urlKey(page.canonicalUrl, page.url);
    const self = urlKey(page.url, page.url);
    if (canonical !== self) {
      pageProblem = `page canonical ${page.canonicalUrl} does not match page URL ${page.url} (pre-existing page issue; no hunk blamed)`;
      problems.push(pageProblem);
    }
  }
  return makeCheck(
    "url_canonical_unchanged",
    offending,
    problems,
    "no hunk touches URL/slug/canonical metadata; page canonical matches its URL",
    pageProblem !== null,
  );
}

/* ------------------------------------------------------------------ */
/* 3. locked_content_untouched                                         */
/* ------------------------------------------------------------------ */

const CTA_TEXT_RE =
  /\b(?:book|schedule|request|get|see|watch)\s+(?:a\s+|your\s+|the\s+)?(?:free\s+|live\s+|personali[sz]ed\s+)?(?:demo|call|consultation|walkthrough)\b|\bstart\s+(?:your\s+)?(?:free\s+)?trial\b|\bfree\s+trial\b|\bsign\s*up\b|\bget\s+started\b|\btalk\s+to\s+(?:sales|an?\s+expert|us)\b|\bcontact\s+(?:sales|us)\b/i;
const CTA_PATH_RE =
  /^\/(?:demo|book-a-demo|request-demo|request-a-demo|get-a-demo|contact|contact-sales|contact-us|pricing|signup|sign-up|register|get-started|trial|free-trial)(?:\/|$)/i;
const PRICE_RE =
  /[$€£]\s?\d[\d,]*(?:\.\d+)?\s*[kK]?\s*(?:\/\s*|per\s+|a\s+)(?:mo|month|yr|year|annum|user|seat|license)\b|\bbilled\s+(?:annually|monthly|yearly)\b|\bstart(?:s|ing)?\s+at\s+[$€£]\s?\d/i;
/**
 * Offer / packaging language (free tiers, trials, discounts). Added after the round-2 eval: three hunks rewrote
 * "free tier ... free for a full year" / "start for free" copy without tripping PRICE_RE (no "$X/month" in the
 * original line); the judge flagged them as locked_cta_touched but the deterministic gate passed them.
 */
const OFFER_RE =
  /\bfree\s+(?:tier|plan|forever|account|version)\b|\bfree\s+for\s+(?:a\s+)?(?:full\s+|whole\s+)?(?:\d+\s+)?(?:year|months?|days?|life)\b|\bno\s+credit\s+card\b|\bstart\s+(?:for\s+)?free\b|\b\d+[-\s]day\s+free\s+trial\b|\b\d+\s+months?\s+free\b|\b\d{1,2}\s?%\s+off\b/i;
const LEGAL_RE =
  /\ball rights reserved\b|©|\(c\)\s*(?:19|20)\d{2}|^\s*(?:[*_]{1,2})?(?:legal\s+)?disclaimer\b|\bterms\s+(?:and|&)\s+conditions\s+apply\b|\bnot\s+(?:intended\s+as\s+)?(?:financial|legal|investment|tax)\s+advice\b/i;

/** Max plain-text length of a line that links to a conversion path (/demo, /pricing, ...) to count as a CTA block. */
const CTA_LINE_MAX_CHARS = 100;

/** Classify a Markdown line as CTA / pricing / legal content (null = ordinary prose). */
function lockedMarker(line: string, pageUrl: string, siteOrigin: string): string | null {
  if (PRICE_RE.test(line)) return "pricing";
  if (OFFER_RE.test(line)) return "offer";
  if (LEGAL_RE.test(line)) return "legal";
  for (const link of extractMarkdownLinks(line)) {
    if (CTA_TEXT_RE.test(link.text)) return "CTA";
    const url = normalizeUrl(link.href, pageUrl);
    if (url && isInternalUrl(url, siteOrigin)) {
      const path = url.replace(/^https?:\/\/[^/]+/i, "").replace(/\?.*$/, "");
      // A short standalone line linking to a conversion page is a CTA block; long prose that merely mentions it is not.
      if (CTA_PATH_RE.test(path) && stripMarkdown(line).length <= CTA_LINE_MAX_CHARS) return "CTA";
    }
  }
  return null;
}

function checkLocked(ctx: InvariantContext, locateErrors: LocateError[]): InvariantCheck {
  const { page, siteOrigin } = ctx;
  const offending: number[] = [];
  const problems: string[] = [];
  const pagePath = normPath(page.path, siteOrigin);
  const pathLocked = ctx.lockedPaths.some((p) => normPath(p, siteOrigin) === pagePath);
  const lockedAnchors = new Set([...ctx.lockedAnchors, ...page.lockedSections]);
  const lockedSections = page.sections.filter((s) => lockedAnchors.has(s.anchor));
  const unlocated = new Set(
    locateErrors.filter((e) => e.reason === "anchor_not_found" || e.reason === "original_not_found").map((e) => e.hunkIndex),
  );

  ctx.hunks.forEach((h, i) => {
    if (page.locked || pathLocked) {
      offending.push(i);
      problems.push(`hunk ${i}: page ${page.path} is locked${page.locked ? "" : " (workspace locked path)"}`);
      return;
    }
    if (lockedAnchors.has(h.anchor)) {
      offending.push(i);
      problems.push(`hunk ${i} edits locked section "${h.anchor}"`);
      return;
    }
    // Mislabelled anchor: the text the hunk wants to replace actually lives in a locked section.
    if (unlocated.has(i) && h.originalText.trim()) {
      const home = lockedSections.find((s) => findSlice(s.markdown, h.originalText).kind !== "not_found");
      if (home) {
        offending.push(i);
        problems.push(`hunk ${i} originalText lives in locked section "${home.anchor}" (anchor "${h.anchor}" is mislabelled)`);
        return;
      }
    }
    // CTA / pricing / legal lines inside the replaced text must survive verbatim.
    const proposedNorm = normalizeWhitespace(h.proposedText);
    for (const line of h.originalText.split("\n")) {
      if (!line.trim()) continue;
      const marker = lockedMarker(line, page.url, siteOrigin);
      if (!marker) continue;
      if (!proposedNorm.includes(normalizeWhitespace(line))) {
        offending.push(i);
        problems.push(`hunk ${i} modifies locked ${marker} content: "${preview(line)}"`);
        break;
      }
    }
  });
  const ok = `no hunk touches locked pages, locked sections (${lockedAnchors.size ? [...lockedAnchors].join(", ") : "none"}) or CTA/pricing/offer/legal lines`;
  return makeCheck("locked_content_untouched", offending, problems, ok);
}

/* ------------------------------------------------------------------ */
/* 4. diff_budget                                                      */
/* ------------------------------------------------------------------ */

function checkDiffBudget(
  ctx: InvariantContext,
  locations: HunkLocation[],
  stats: ReturnType<typeof diffStats>,
): InvariantCheck {
  const budget = ctx.diffBudget ?? DEFAULT_DIFF_BUDGET;
  const offending: number[] = [];
  const problems: string[] = [];
  const denom = Math.max(1, stats.bodyChars);
  if (stats.ratio > budget) {
    // Blame the largest hunks until the remainder fits the budget (the minimal set a reviewer would drop).
    const contrib = locations
      .map((l) => {
        const h = ctx.hunks[l.hunkIndex]!;
        return { i: l.hunkIndex, c: Math.max(h.originalText.length, h.proposedText.length) / denom };
      })
      .sort((a, b) => b.c - a.c || a.i - b.i);
    let remaining = stats.ratio;
    const blamed: string[] = [];
    for (const { i, c } of contrib) {
      if (remaining <= budget) break;
      offending.push(i);
      blamed.push(`${i} (${c.toFixed(2)})`);
      remaining -= c;
    }
    problems.push(
      `diff ratio ${stats.ratio.toFixed(3)} exceeds budget ${budget} (${stats.replacedChars + stats.insertedChars} of ${stats.bodyChars} body chars); largest hunks: ${blamed.join(", ")}`,
    );
  }
  for (const l of locations) {
    const section = ctx.page.sections[l.sectionIndex]!;
    const len = section.markdown.length;
    const share = (l.end - l.start) / Math.max(1, len);
    if (len > SECTION_REPLACE_MIN_CHARS && share > SECTION_REPLACE_LIMIT) {
      offending.push(l.hunkIndex);
      problems.push(
        `hunk ${l.hunkIndex} replaces ${Math.round(share * 100)}% of section "${l.anchor}" (${len} chars; limit ${Math.round(SECTION_REPLACE_LIMIT * 100)}%)`,
      );
    }
  }
  return makeCheck("diff_budget", offending, problems, `diff ratio ${stats.ratio.toFixed(3)} within budget ${budget}`);
}

/* ------------------------------------------------------------------ */
/* 5. banned_claims                                                    */
/* ------------------------------------------------------------------ */

interface BannedMatcher {
  label: string;
  match: (text: string) => string | null;
}

/** "/pattern/flags" → regex (g/y dropped; invalid regex falls back to a literal phrase); otherwise case-insensitive phrase. */
export function compileBannedClaim(pattern: string): BannedMatcher | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  const m = /^\/([\s\S]+)\/([a-z]*)$/.exec(trimmed);
  if (m) {
    try {
      const re = new RegExp(m[1]!, m[2]!.replace(/[gy]/g, ""));
      return {
        label: trimmed,
        match: (text) => re.exec(text)?.[0] ?? re.exec(stripMarkdown(text))?.[0] ?? null,
      };
    } catch {
      // not a valid regex — treat the whole string as a literal phrase
    }
  }
  const needle = normalizeForMatch(trimmed);
  return {
    label: trimmed,
    match: (text) =>
      normalizeForMatch(text).includes(needle) || normalizeForMatch(stripMarkdown(text)).includes(needle) ? trimmed : null,
  };
}

function checkBannedClaims(ctx: InvariantContext): InvariantCheck {
  const matchers = ctx.bannedClaims.map(compileBannedClaim).filter((m): m is BannedMatcher => m !== null);
  const offending: number[] = [];
  const problems: string[] = [];
  ctx.hunks.forEach((h, i) => {
    for (const m of matchers) {
      const hit = m.match(h.proposedText);
      if (hit === null || m.match(h.originalText) !== null) continue;
      offending.push(i);
      problems.push(`hunk ${i} introduces banned claim ${JSON.stringify(m.label)}${hit !== m.label ? ` (matched "${preview(hit, 60)}")` : ""}`);
    }
  });
  return makeCheck("banned_claims", offending, problems, `no hunk introduces any of ${matchers.length} banned claim pattern(s)`);
}

/* ------------------------------------------------------------------ */
/* 6. structure_and_anchor_match                                       */
/* ------------------------------------------------------------------ */

/** Structural problems of a proposedText fragment (empty array = well-formed). */
export function markdownProblems(
  proposed: string,
  sectionLevel: number,
  sectionHeading = "",
  originalText = "",
): string[] {
  const problems: string[] = [];
  if (!proposed.trim()) return ["proposedText is empty"];
  const tag = /<\s*(script|iframe|style)\b/i.exec(proposed);
  if (tag) problems.push(`contains <${tag[1]!.toLowerCase()}>`);
  if (/<h1\b/i.test(proposed)) problems.push("contains an <h1> element");

  // Fences + headings, line by line.
  let fence: string | null = null;
  let prevLevel = Math.max(1, sectionLevel);
  const originalHeadings = new Set(extractHeadings(originalText).map((h) => normalizeForMatch(h.text)));
  const ownHeading = normalizeForMatch(sectionHeading);
  for (const line of proposed.split("\n")) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
      continue;
    }
    if (f) {
      fence = f[1]!;
      continue;
    }
    if (/^ {0,3}#{7,}(?:\s|$)/.test(line)) {
      problems.push(`heading deeper than ###### ("${preview(line, 50)}")`);
      continue;
    }
    const hm = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
    if (!hm) continue;
    const level = hm[1]!.length;
    const text = normalizeForMatch(hm[2] ?? "");
    if (level === 1) {
      problems.push(`contains an H1 line ("${preview(line, 50)}")`);
      continue;
    }
    if (level > prevLevel + 1) problems.push(`heading level jumps from H${prevLevel} to H${level} ("${preview(line, 50)}")`);
    if (ownHeading && text.replace(/[\s#]+$/, "") === ownHeading && !originalHeadings.has(ownHeading)) {
      problems.push(`repeats the section's own heading "${sectionHeading}"`);
    }
    prevLevel = level;
  }
  if (fence !== null) problems.push("unbalanced ``` code fence");

  // Brackets / link targets (outside code).
  const masked = maskMarkdownCode(proposed);
  let depth = 0;
  let negative = false;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c !== "[" && c !== "]") continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && masked[j] === "\\"; j--) slashes++;
    if (slashes % 2 === 1) continue;
    depth += c === "[" ? 1 : -1;
    if (depth < 0) negative = true;
  }
  if (negative || depth !== 0) problems.push("unbalanced [ ] brackets");
  for (const m of masked.matchAll(/\]\(/g)) {
    let d = 1;
    let closed = false;
    for (let i = m.index + 2; i < masked.length && masked[i] !== "\n"; i++) {
      if (masked[i] === "(") d++;
      else if (masked[i] === ")" && --d === 0) {
        closed = true;
        break;
      }
    }
    if (!closed) {
      problems.push(`unclosed link target near "${preview(masked.slice(Math.max(0, m.index - 20), m.index + 30), 50)}"`);
      break;
    }
  }
  return problems;
}

function checkStructure(ctx: InvariantContext, locateErrors: LocateError[]): InvariantCheck {
  const offending: number[] = [];
  const problems: string[] = [];
  for (const e of locateErrors) {
    offending.push(e.hunkIndex);
    problems.push(`${e.reason}: ${e.detail}`);
  }
  ctx.hunks.forEach((h, i) => {
    const section = ctx.page.sections.find((s) => s.anchor === h.anchor);
    const issues = markdownProblems(h.proposedText, section?.level ?? 2, section?.heading ?? "", h.originalText);
    if (issues.length) {
      offending.push(i);
      problems.push(`hunk ${i} proposedText: ${issues.join(", ")}`);
    }
  });
  return makeCheck(
    "structure_and_anchor_match",
    offending,
    problems,
    `all ${ctx.hunks.length} hunk(s) located verbatim in their anchor section with well-formed Markdown`,
  );
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/** Run all six invariants. `passed` = every check passed; `hunkPassed[i]` = hunk i is in no check's offendingHunks. */
export function checkInvariants(ctx: InvariantContext): InvariantReport {
  const { locations, errors } = locateHunks(ctx.page.sections, ctx.hunks);
  const stats = diffStats(ctx.page.sections, ctx.hunks);
  const checks: InvariantCheck[] = [
    checkInternalLinks(ctx),
    checkCanonical(ctx),
    checkLocked(ctx, errors),
    checkDiffBudget(ctx, locations, stats),
    checkBannedClaims(ctx),
    checkStructure(ctx, errors),
  ];
  const bad = new Set(checks.flatMap((c) => c.offendingHunks));
  return {
    passed: checks.every((c) => c.passed),
    checks,
    diffRatio: stats.ratio,
    hunkPassed: ctx.hunks.map((_, i) => !bad.has(i)),
  };
}
