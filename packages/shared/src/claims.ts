/**
 * Claim grounding (product spec §2.4 "Claim Verification Pass").
 *
 * 1. extractNewClaimTokens — deterministic scan of each hunk for claim-bearing tokens (numbers, percents,
 *    currency, years, dates, proper nouns) that appear in proposedText but NOT in originalText.
 * 2. finalizeClaims — the anti-hallucination gate applied to the verifier LLM's output. The LLM saying
 *    "verified" is never trusted on its own: a real Brand Fact id must resolve, or the evidence snippet must be
 *    verbatim in the crawled text of the cited page. New numeric/date tokens the verifier skipped become extra
 *    deterministic claims, and specific numbers that exist nowhere in the evidence corpus are "ungrounded".
 * 3. recheckClaimEvidence — require the quote to carry the figure and scope, and flag missed assertions.
 *    Runs again at approval for drafts created under older rules.
 */
import { missedScopeClaims, scopeMismatch } from "./claim-scope.js";
import type { ClaimType, ClaimVerification, LlmClaimJudgement, RefreshHunk, StoredBrandFact } from "./schemas.js";
import { containsVerbatim, maskMarkdownCode, normalizeForMatch, stripMarkdown, urlKey } from "./text.js";

export interface ClaimToken {
  hunkIndex: number;
  token: string;
  kind: "number" | "percent" | "currency" | "year" | "date" | "proper_noun";
}
type TokenKind = ClaimToken["kind"];

interface FoundToken {
  token: string;
  kind: TokenKind;
  key: string;
  index: number;
}

/* ------------------------------------------------------------------ */
/* Token patterns                                                      */
/* ------------------------------------------------------------------ */

const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const YEAR = "(?:19|20)\\d{2}";
const NUM = "\\d(?:[\\d,]*\\d)?(?:\\.\\d+)?";
const MAGNITUDE = "(?:\\s?(?:million|billion|thousand|trillion|bn|mn)\\b|[kKmMbB](?![\\p{L}\\p{N}]))";

/** Ordered by priority: earlier patterns consume their characters so later ones can't re-match inside them. */
const PATTERNS: { kind: Exclude<TokenKind, "proper_noun">; re: RegExp }[] = [
  {
    kind: "date",
    re: new RegExp(
      [
        `\\b${MONTH}\\.?(?:\\s+\\d{1,2}(?:st|nd|rd|th)?,?)?\\s+${YEAR}\\b`,
        `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\.?,?\\s+${YEAR}\\b`,
        `\\bQ[1-4]\\s?${YEAR}\\b`,
        `\\bFY\\s?${YEAR}\\b`,
        `\\b${YEAR}-\\d{2}-\\d{2}\\b`,
      ].join("|"),
      "gu",
    ),
  },
  {
    kind: "currency",
    re: new RegExp(
      `(?:US\\$|[$€£¥₹]|\\b(?:USD|EUR|GBP)\\s?)${NUM}${MAGNITUDE}?|(?<![\\p{L}\\p{N}.,])${NUM}\\s?(?:USD|EUR|GBP|dollars|euros|pounds)\\b`,
      "gu",
    ),
  },
  { kind: "percent", re: new RegExp(`(?<![\\p{L}\\p{N}.,])${NUM}\\s?(?:%|percent\\b|per\\s+cent\\b)`, "gu") },
  { kind: "year", re: new RegExp(`(?<![\\p{L}\\p{N}.,$€£¥₹])${YEAR}s?(?![\\p{L}\\p{N}%]|[.,]\\d)`, "gu") },
  { kind: "number", re: /(?<![\p{L}\p{N}.,/])\d+\/\d+(?![\p{L}\p{N}/])/gu },
  {
    kind: "number",
    re: new RegExp(
      `(?<![\\p{L}\\p{N}_.,$€£¥₹/])${NUM}(?:\\s?(?:million|billion|thousand|trillion)\\b|(?:x|X|k|K|M|B|bn)(?![\\p{L}\\p{N}])|\\+)?(?![\\p{L}\\p{N}]|[.,]\\d)`,
      "gu",
    ),
  },
];

const MONTH_KEYS: [RegExp, string][] = [
  [/^jan/, "jan"],
  [/^feb/, "feb"],
  [/^mar/, "mar"],
  [/^apr/, "apr"],
  [/^may/, "may"],
  [/^jun/, "jun"],
  [/^jul/, "jul"],
  [/^aug/, "aug"],
  [/^sep/, "sep"],
  [/^oct/, "oct"],
  [/^nov/, "nov"],
  [/^dec/, "dec"],
];

/** Numeric core of a token: first number with thousands separators removed ("$1,200k" → "1200"). */
function numCore(s: string): string {
  const m = /\d(?:[\d,]*\d)?(?:\.\d+)?/.exec(s);
  return m ? m[0].replace(/,/g, "") : s;
}

function magnitudeSuffix(t: string): string {
  if (/(?:thousand|k)$/.test(t)) return "k";
  if (/(?:million|mn|m)$/.test(t)) return "m";
  if (/(?:billion|bn|b)$/.test(t)) return "b";
  if (/trillion$/.test(t)) return "t";
  return "";
}

/** Canonical comparison key so "1,200"≡"1200", "40 percent"≡"40%", "January 2026"≡"Jan 2026", "$1.5 million"≡"$1.5M". */
function keyFor(kind: TokenKind, token: string): string {
  const t = normalizeForMatch(token).replace(/\s+/g, "");
  switch (kind) {
    case "percent":
      return `${numCore(t)}%`;
    case "currency": {
      const sym = /€|eur/.test(t) ? "€" : /£|gbp|pound/.test(t) ? "£" : /¥/.test(t) ? "¥" : /₹/.test(t) ? "₹" : "$";
      const rest = t.replace(/^(?:us\$|[$€£¥₹]|usd|eur|gbp)/, "").replace(/(?:usd|eur|gbp|dollars|euros|pounds)$/, "");
      return `${sym}${numCore(rest)}${magnitudeSuffix(rest)}`;
    }
    case "number": {
      if (/^\d+\/\d+$/.test(t)) return t;
      const suffix = t.endsWith("x") ? "x" : t.endsWith("+") ? "+" : magnitudeSuffix(t);
      return `${numCore(t)}${suffix}`;
    }
    case "year":
      return t;
    case "date": {
      const parts = normalizeForMatch(token)
        .replace(/[.,]/g, " ")
        .replace(/(\d)(?:st|nd|rd|th)\b/g, "$1")
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => MONTH_KEYS.find(([re]) => re.test(p))?.[1] ?? p);
      return parts.join(" ");
    }
    case "proper_noun":
      return normalizeForMatch(token);
  }
}

/** Remove things that contain digits but are not claims: code, URLs/link targets, HTML, footnote refs, list numbering. */
function prepForTokens(md: string): string {
  return maskMarkdownCode(md)
    .replace(/\]\((?:<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"\n]*")?\s*\)/g, "] ")
    .replace(/<[^>\n]*>/g, " ")
    .replace(/\bhttps?:\/\/\S+/g, " ")
    .replace(/\[\^\d+\]/g, " ")
    .replace(/^(\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)*)\d{1,3}[.)](?=\s)/gm, (m: string, p: string) => p + " ".repeat(m.length - p.length));
}

/* ------------------------------------------------------------------ */
/* Proper nouns (best-effort)                                          */
/* ------------------------------------------------------------------ */

const STARTERS = new Set(
  (
    "the this that these those it its our your we you they their in on at for with from by to of and but or if when " +
    "while how what why where who which use using learn read see try get start step here there once after before most " +
    "many some every each all both more less also however instead then now today next first second third finally " +
    "a an as is are be can will should do does not no yes so"
  ).split(" "),
);
const GENERIC_CAPS = new Set(
  "key takeaway takeaways tip tips pro note example summary faq faqs table contents step steps best practice practices bottom line conclusion overview introduction quick answer tl dr".split(
    " ",
  ),
);

const WORD_RE = /[\p{L}\p{N}](?:[\p{L}\p{N}'’&.-]*[\p{L}\p{N}])?/gu;

function isCapitalized(w: string): boolean {
  return /^\p{Lu}/u.test(w);
}
function isCamel(w: string): boolean {
  return /^\p{Ll}+\p{Lu}/u.test(w) || /^\p{Lu}\p{Ll}+\p{Lu}/u.test(w);
}
function isAcronym(w: string): boolean {
  return /^[\p{Lu}\p{N}]+$/u.test(w);
}

function extractProperNouns(prepped: string, knownWords: Set<string>, knownPhrases: Set<string>): FoundToken[] {
  const out: FoundToken[] = [];
  let lineStart = 0;
  for (const rawLine of prepped.split("\n")) {
    const offset = lineStart;
    lineStart += rawLine.length + 1;
    if (/^ {0,3}#/.test(rawLine) || /^\s*\|?\s*:?-{2,}/.test(rawLine)) continue;
    const line = rawLine.replace(/[*_`[\]~]/g, " ");
    const words = [...line.matchAll(WORD_RE)].map((m) => ({ w: m[0], start: m.index, end: m.index + m[0].length }));
    let i = 0;
    while (i < words.length) {
      const first = words[i]!;
      if (!isCapitalized(first.w) && !isCamel(first.w)) {
        i++;
        continue;
      }
      const before = line.slice(i === 0 ? 0 : words[i - 1]!.end, first.start);
      const sentenceStart = i === 0 ? !/[\p{L}\p{N}]/u.test(line.slice(0, first.start)) || /[.!?:;|]/.test(before) : /[.!?:;|]/.test(before);
      const run = [first];
      let j = i + 1;
      while (j < words.length && isCapitalized(words[j]!.w) && /^[ \t]+$/.test(line.slice(words[j - 1]!.end, words[j]!.start))) {
        run.push(words[j]!);
        j++;
      }
      i = j;
      let ws = run.map((r) => r.w);
      let atSentenceStart = sentenceStart;
      while (ws.length && STARTERS.has(ws[0]!.toLowerCase()) && !isCamel(ws[0]!)) {
        ws = ws.slice(1);
        atSentenceStart = false;
      }
      // A sentence-initial capital is not evidence of a proper noun ("Check H2 tags", "Track Salesforce leads"):
      // short runs lose their first word; 3+ word runs ("Google Search Console helps") are kept whole.
      if (atSentenceStart && ws.length > 0 && ws.length < 3 && !isCamel(ws[0]!)) {
        ws = ws.slice(1);
        atSentenceStart = false;
      }
      while (ws.length && STARTERS.has(ws[ws.length - 1]!.toLowerCase())) ws = ws.slice(0, -1);
      if (ws.length === 0) continue;
      const meaningful = ws.filter((w) => !knownWords.has(w.toLowerCase()) && !GENERIC_CAPS.has(w.toLowerCase()));
      if (meaningful.length === 0) continue;
      const phrase = ws.join(" ");
      if (knownPhrases.has(normalizeForMatch(phrase))) continue;
      let keep = false;
      if (ws.length >= 2) keep = !ws.every(isAcronym) && meaningful.length >= 1 && !(meaningful.length === 1 && isAcronym(meaningful[0]!));
      else {
        const w = ws[0]!;
        keep = isCamel(w) || (!atSentenceStart && w.length >= 3 && !isAcronym(w));
      }
      if (keep) {
        const startWord = run.find((r) => r.w === ws[0]) ?? first;
        out.push({ token: phrase, kind: "proper_noun", key: keyFor("proper_noun", phrase), index: offset + startWord.start });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Extraction                                                          */
/* ------------------------------------------------------------------ */

function extractTokens(md: string, known: string[] = [], withProperNouns = true): FoundToken[] {
  const prepped = prepForTokens(md);
  const taken = new Uint8Array(prepped.length);
  const out: FoundToken[] = [];
  for (const { kind, re } of PATTERNS) {
    for (const m of prepped.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      let free = true;
      for (let k = start; k < end; k++) if (taken[k]) free = false;
      if (!free) continue;
      taken.fill(1, start, end);
      const token = m[0].trim();
      out.push({ token, kind, key: keyFor(kind, token), index: start });
    }
  }
  if (withProperNouns) {
    const knownPhrases = new Set(known.map((k) => normalizeForMatch(k)).filter(Boolean));
    const knownWords = new Set(known.flatMap((k) => normalizeForMatch(k).split(" ")).filter(Boolean));
    // Blank out characters already claimed by date/number tokens so "January 2026" doesn't also yield "January".
    let rest = "";
    for (let k = 0; k < prepped.length; k++) rest += taken[k] && prepped[k] !== "\n" ? " " : prepped[k];
    out.push(...extractProperNouns(rest, knownWords, knownPhrases));
  }
  return out.sort((a, b) => a.index - b.index);
}

function coresOf(tokens: FoundToken[]): Set<string> {
  const cores = new Set<string>();
  for (const t of tokens) for (const m of t.token.matchAll(/\d(?:[\d,]*\d)?(?:\.\d+)?/g)) cores.add(m[0].replace(/,/g, ""));
  return cores;
}

/**
 * Claim-bearing tokens in each hunk's proposedText that do not occur in its originalText:
 * numbers (3x, 10k, 1,200, 24/7, #1), percents, currency, years (19xx/20xx), dates (month-year, "March 5, 2026",
 * Q3 2026, ISO), and best-effort proper nouns / product names (multi-word Capitalized runs, CamelCase names,
 * capitalized words mid-sentence; heading lines, sentence-initial common words and knownEntities are skipped).
 * Numbers inside URLs, code, list numbering and footnote refs are ignored. A token is "not new" when the original
 * has the same canonical key (1,200≡1200, 40 percent≡40%) or — for years — the same year in a date
 * anywhere (e.g. "2026" when the original says "January 2026"). One entry per (hunk, kind, key), in text order.
 */
export function extractNewClaimTokens(hunks: RefreshHunk[], knownEntities: string[] = []): ClaimToken[] {
  const out: ClaimToken[] = [];
  hunks.forEach((h, hunkIndex) => {
    const before = extractTokens(h.originalText, knownEntities);
    const beforeKeys = new Set(before.map((t) => `${t.kind}:${t.key}`));
    const beforeYears = coresOf(before.filter((t) => t.kind === "date"));
    const beforePlain = normalizeForMatch(stripMarkdown(h.originalText));
    const seen = new Set<string>();
    for (const t of extractTokens(h.proposedText, knownEntities)) {
      const k = `${t.kind}:${t.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (beforeKeys.has(k)) continue;
      if (t.kind === "year" && beforeYears.has(t.key)) continue;
      if (t.kind === "proper_noun" && beforePlain.includes(t.key)) continue;
      out.push({ hunkIndex, token: t.token, kind: t.kind });
    }
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* Token presence                                                      */
/* ------------------------------------------------------------------ */

interface TokenIndex {
  keys: Set<string> | null;
  source: string;
  text: string;
}

function makeIndex(text: string, source: string): TokenIndex {
  return { keys: null, source, text };
}

/** Compare full values and units. A bare 40 cannot ground 40%, 40k, $40 or vice versa. */
function indexHas(ix: TokenIndex, kind: TokenKind, token: string): boolean {
  ix.keys ??= new Set(extractTokens(ix.text, [], false).map((t) => t.kind + ":" + t.key));
  return ix.keys.has(kind + ":" + keyFor(kind, token));
}

/* ------------------------------------------------------------------ */
/* finalizeClaims                                                      */
/* ------------------------------------------------------------------ */

/** pageTextByUrl: crawled page markdown keyed by normalized URL (any URL form is accepted; matched via urlKey). */
export interface EvidenceCorpus {
  /** Keep retired citations identifiable even if another URL would otherwise verify the quote. */
  retiredFactIds?: readonly string[];
  facts: StoredBrandFact[];
  pageTextByUrl: Record<string, string>;
  /** URL of the page under refresh — its own text counts as evidence for deterministic tokens. */
  selfUrl?: string;
}

const NUMERIC_KINDS: ReadonlySet<TokenKind> = new Set(["number", "percent", "currency"]);
const DETERMINISTIC_KINDS: ReadonlySet<TokenKind> = new Set(["number", "percent", "currency", "year", "date"]);

/** An evidence snippet must carry real content to count (≥ 2 words and ≥ 8 chars after normalization). */
function substantive(snippet: string): boolean {
  const n = normalizeForMatch(stripMarkdown(snippet));
  if (n.length < 8) return false;
  if (n.split(" ").length >= 2) return true;
  // CJK/Thai and similar scripts do not require spaces between words.
  const words = new Intl.Segmenter("und", { granularity: "word" }).segment(n);
  let count = 0;
  for (const word of words) if (word.isWordLike && ++count >= 2) return true;
  return false;
}

function sentenceContaining(md: string, kind: TokenKind, token: string): string {
  const plain = stripMarkdown(md);
  const sentences = plain.split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'(])|\n+/u).map((s) => s.trim()).filter(Boolean);
  const hit = sentences.find((s) => indexHas(makeIndex(s, ""), kind, token));
  const s = hit ?? token;
  return s.length > 300 ? `${s.slice(0, 299)}…` : s;
}

/**
 * Deterministic post-processing of the verifier LLM's claims:
 * - Claims with an invalid hunkIndex are dropped. Statuses are never upgraded.
 * - factId must resolve in corpus.facts (sourceUrl/evidenceSnippet are then taken from the fact, and the fact must
 *   itself be verbatim-verified); an unknown factId is nulled. Otherwise evidenceSnippet must be substantive and
 *   containsVerbatim() in pageTextByUrl[sourceUrl] for a crawled sourceUrl.
 * - "verified" without such evidence → "needs_review" (downgradedFrom "verified", evidenceVerbatim false).
 *   "verified" whose claim states a number/percent/currency/year/date that the evidence doesn't contain →
 *   "needs_review" as well (verbatim snippet, wrong number — the classic hallucinated statistic).
 * - Every number/percent/currency/year/date ClaimToken not covered by a claim of the same hunk becomes an extra
 *   claim (origin "deterministic"), one per sentence: "ungrounded" if any number/percent/currency in it appears in no
 *   Brand Fact quotation, not on the page under refresh (corpus.selfUrl) and not on any page the hunk cites,
 *   else "needs_review". (Round-1 negative controls showed that "appears anywhere among 200 crawled pages" let an
 *   injected "87% of B2B buyers…" statistic through as needs_review: common numbers occur somewhere on any site.)
 */
export function finalizeClaims(
  judgements: LlmClaimJudgement[],
  hunks: RefreshHunk[],
  corpus: EvidenceCorpus,
  tokens: ClaimToken[],
): ClaimVerification[] {
  const retired = new Set(corpus.retiredFactIds);
  const available = corpus.facts.filter(f => !retired.has(f.id));
  const facts = new Map(available.map((f) => [f.id, f]));
  const pages = new Map<string, string>();
  for (const [url, text] of Object.entries(corpus.pageTextByUrl)) pages.set(urlKey(url, url), text);
  const pageFor = (url: string | null): string | undefined => (url ? pages.get(urlKey(url, url)) : undefined);
  const validHunk = (i: number) => Number.isInteger(i) && i >= 0 && i < hunks.length;

  const out: ClaimVerification[] = [];
  for (const j of judgements) {
    if (!validHunk(j.hunkIndex)) continue;
    let factId: string | null = null;
    let sourceUrl = j.sourceUrl;
    let evidenceSnippet = j.evidenceSnippet;
    let verbatim = false;
    let why: string | null = null;
    const fact = j.factId ? facts.get(j.factId) : undefined;
    if (j.factId && retired.has(j.factId.toLowerCase())) {
      factId = j.factId.toLowerCase();
      why = "The cited fact was retired";
      evidenceSnippet = null;
    } else if (fact) {
      factId = fact.id;
      sourceUrl = fact.sourceUrl;
      evidenceSnippet = fact.evidenceSnippet;
      const page = pageFor(fact.sourceUrl);
      verbatim = page === undefined ? fact.verifiedVerbatim : containsVerbatim(page, fact.evidenceSnippet);
      if (!verbatim) why = `Brand Fact ${fact.id} is not verbatim-verified against ${fact.sourceUrl}`;
    } else {
      const unknownFact = j.factId ? `factId "${j.factId}" does not exist in the Brand Fact Store; ` : "";
      const page = pageFor(sourceUrl);
      if (!evidenceSnippet || !sourceUrl) why = `${unknownFact}no evidence snippet + source URL`;
      else if (page === undefined) why = `${unknownFact}source ${sourceUrl} is not a crawled page`;
      else if (!substantive(evidenceSnippet)) why = `${unknownFact}evidence snippet "${evidenceSnippet}" is too short to ground a claim`;
      else if (!containsVerbatim(page, evidenceSnippet)) why = `${unknownFact}evidence snippet not found verbatim in ${sourceUrl}`;
      else verbatim = true;
    }
    let status = j.status;
    let downgradedFrom: ClaimVerification["downgradedFrom"] = null;
    if (j.status === "verified") {
      if (why) {
        status = "needs_review";
        downgradedFrom = "verified";
      }
    }
    out.push({
      hunkIndex: j.hunkIndex,
      claim: j.claim,
      claimType: j.claimType,
      status,
      factId,
      sourceUrl: sourceUrl ?? null,
      evidenceSnippet: evidenceSnippet ?? null,
      reasoning: downgradedFrom ? `[deterministic] downgraded verified → needs_review: ${why}. Verifier said: ${j.reasoning}` : j.reasoning,
      evidenceVerbatim: verbatim,
      downgradedFrom,
      origin: "llm",
    });
  }

  // Grounding sources for deterministic claims: facts + the page itself + the hunk's own cited pages. Built lazily.
  let factSources: TokenIndex[] | null = null;
  const pageIndexes = new Map<string, TokenIndex | null>();
  const pageIndex = (url: string): TokenIndex | null => {
    const key = urlKey(url, url);
    if (!pageIndexes.has(key)) {
      const text = pages.get(key);
      pageIndexes.set(key, text === undefined ? null : makeIndex(text, url));
    }
    return pageIndexes.get(key) ?? null;
  };
  const groundingSource = (kind: TokenKind, token: string, hunkIndex: number): string | null => {
    factSources ??= available.map((f) => makeIndex(f.evidenceSnippet, `Brand Fact ${f.id} (${f.sourceUrl})`));
    const urls = [...(corpus.selfUrl ? [corpus.selfUrl] : []), ...(hunks[hunkIndex]?.citedUrls ?? [])];
    const candidates = [...factSources, ...urls.map(pageIndex).filter((x): x is TokenIndex => x !== null)];
    return candidates.find((s) => indexHas(s, kind, token))?.source ?? null;
  };

  const claimIndexByHunk = new Map<number, TokenIndex[]>();
  for (const c of out) claimIndexByHunk.set(c.hunkIndex, [...(claimIndexByHunk.get(c.hunkIndex) ?? []), makeIndex(c.claim, "")]);

  const groups = new Map<string, { hunkIndex: number; sentence: string; tokens: ClaimToken[] }>();
  for (const t of tokens) {
    if (!DETERMINISTIC_KINDS.has(t.kind) || !validHunk(t.hunkIndex)) continue;
    const covered = (claimIndexByHunk.get(t.hunkIndex) ?? []).some((ix) => indexHas(ix, t.kind, t.token));
    if (covered) continue;
    const sentence = sentenceContaining(hunks[t.hunkIndex]!.proposedText, t.kind, t.token);
    const key = `${t.hunkIndex}\u0000${sentence}`;
    const g = groups.get(key) ?? { hunkIndex: t.hunkIndex, sentence, tokens: [] };
    g.tokens.push(t);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const notes: string[] = [];
    let ungrounded = false;
    for (const t of g.tokens) {
      if (!NUMERIC_KINDS.has(t.kind)) {
        notes.push(`"${t.token}" (${t.kind}) needs human confirmation`);
        continue;
      }
      const src = groundingSource(t.kind, t.token, g.hunkIndex);
      if (src) notes.push(`"${t.token}" (${t.kind}) appears in ${src} but no claim ties it to evidence`);
      else {
        ungrounded = true;
        notes.push(`"${t.token}" (${t.kind}) appears in no Brand Fact, not on this page and not on any page the hunk cites`);
      }
    }
    const claimType: ClaimType = g.tokens.some((t) => NUMERIC_KINDS.has(t.kind)) ? "numeric" : "date";
    out.push({
      hunkIndex: g.hunkIndex,
      claim: g.sentence,
      claimType,
      status: ungrounded ? "ungrounded" : "needs_review",
      factId: null,
      sourceUrl: null,
      evidenceSnippet: null,
      reasoning: `[deterministic] new token(s) introduced by hunk ${g.hunkIndex} were not covered by any verifier claim: ${notes.join("; ")}.`,
      evidenceVerbatim: false,
      downgradedFrom: null,
      origin: "deterministic",
    });
  }
  return hunks.flatMap((hunk, i) => recheckClaimEvidence(hunk, i, out.filter((c) => c.hunkIndex === i), corpus.selfUrl));
}

/** Reapply checks to saved drafts. Keep stored ordering, append missing warnings, never upgrade. */
export function recheckClaimEvidence(
  hunk: RefreshHunk,
  hunkIndex: number,
  claims: ClaimVerification[],
  selfUrl?: string,
  currentPages?: ReadonlyMap<string, string>,
): ClaimVerification[] {
  const checked = claims.map((c): ClaimVerification => {
    if (c.status !== "verified") return c;
    const snippet = c.evidenceSnippet;
    const current = c.sourceUrl ? currentPages?.get(urlKey(c.sourceUrl, selfUrl ?? c.sourceUrl)) : undefined;
    if (currentPages && current === undefined) {
      return {
        ...c, evidenceVerbatim: false, status: "needs_review", downgradedFrom: "verified",
        reasoning: "The source is missing or its latest scan failed. Check the source before approving. Verifier said: " + c.reasoning,
      };
    }
    if (snippet && current !== undefined && !containsVerbatim(current, snippet)) {
      return {
        ...c, evidenceVerbatim: false, status: "needs_review", downgradedFrom: "verified",
        reasoning: "The saved quote is missing from the latest crawl. Check the source again. Verifier said: " + c.reasoning,
      };
    }
    let reason: string | null = null;
    if (!c.evidenceVerbatim || !snippet || !substantive(snippet)) {
      reason = "This claim has no verified supporting quotation.";
    } else if (!c.factId && selfUrl && (!c.sourceUrl ||
      ![selfUrl, ...hunk.citedUrls].some((url) => urlKey(url, selfUrl) === urlKey(c.sourceUrl!, selfUrl)))) {
      reason = "The source is neither this page nor a citation for this edit.";
    } else {
      const quote = makeIndex(snippet, "");
      const missing = extractTokens(c.claim, [], false).filter((t) => !indexHas(quote, t.kind, t.token));
      reason = missing.length
        ? 'The evidence does not contain ' + missing.map((t) => '"' + t.token + '"').join(", ") + '. Check the figure and units.'
        : scopeMismatch(c.claim, snippet, hunk.proposedText);
    }
    if (!reason) return c;
    return { ...c, status: "needs_review", downgradedFrom: "verified", reasoning: reason + " Verifier said: " + c.reasoning };
  });
  return [...checked, ...missedScopeClaims(hunk, hunkIndex, checked)];
}

export function summarizeClaims(claims: ClaimVerification[]): { verified: number; needs_review: number; ungrounded: number } {
  const s = { verified: 0, needs_review: 0, ungrounded: 0 };
  for (const c of claims) s[c.status]++;
  return s;
}

/** Unresolved claims require individual review, even when the page score passes. */
export function blocksAutoApproval(claims: ClaimVerification[]): boolean {
  return claims.some((c) => c.status !== "verified");
}

/** Exposed for tests/debugging: canonical key of a token ("1,200" → "1200", "40 percent" → "40%"). */
export function claimTokenKey(kind: TokenKind, token: string): string {
  return keyFor(kind, token);
}
