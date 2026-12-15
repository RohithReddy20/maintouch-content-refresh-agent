/**
 * Site-level findings (deterministic, no LLM) that a per-page refresh must not try to fix hunk by hunk
 * (evals/report.md §4.3, §6, §9):
 *
 * 1. Offer-copy contradictions — offer claims in blog posts (free tier/plan, "free for a year", "N prompts free",
 *    trial length, discounts) compared with the pricing page(s) + pricing-category Brand Facts. Observer decision (a):
 *    offer copy stays locked (invariant 3 blocks hunks that edit it); ONE site-level finding goes to the pricing owner.
 * 2. Cannibalization clusters — block-level target-query conflicts from the latest drafting output of every
 *    non-superseded refresh run, plus block-level title/H1 overlap between blog pages, merged with union-find into
 *    URL groups for a human intent check.
 *
 * Phrase classes mirror OFFER_RE / PRICE_RE in packages/shared/src/invariants.ts (free tier|plan|forever|account|
 * version, "free for a (full) year/N months", "N-day free trial", "N months free", "N% off", "starts at $N").
 */
import { createHash } from "node:crypto";
import { currentSearchRows, searchIsCurrent } from "../gsc/windows.js";
import { and, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import {
  CannibalizationConflictSchema,
  CLUSTER_MIN_TOKEN_OVERLAP,
  DEFAULT_BLOCK_THRESHOLD,
  findCannibalization,
  MIN_SHARED_TOKENS_FOR_OVERLAP,
  normalizeWhitespace,
  slugText,
  stripMarkdown,
  tokenize,
  trigrams,
  urlKey,
  type CannibalizationConflict,
  type CannibalizationPage,
} from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { brandFacts, brandProfiles, gscMetrics, offerReviews, pages, refreshRuns, runSteps, workspaces } from "../db/schema.js";
import { toQueryPhrase } from "../gsc/fixture.js";
import { factsProfileIdOf } from "../refresh/context.js";

/* ================================================================== */
/* 1. Offer-copy contradictions                                        */
/* ================================================================== */

export const OFFER_CLASSES = ["free_tier", "free_for_period", "free_prompt_quota", "trial_length", "discount"] as const;
export type OfferClass = (typeof OFFER_CLASSES)[number];

export const OFFER_CLASS_LABELS: Record<OfferClass, string> = {
  free_tier: "Free tier / free plan / free forever",
  free_for_period: "Free for a period (\"free for a full year\")",
  free_prompt_quota: "Free usage quota (\"35 prompts free\")",
  trial_length: "Free-trial length",
  discount: "Discount (\"N% off\", \"N months free\")",
};

export interface OfferClaim {
  class: OfferClass;
  /** Normalized value: "free tier", "1 year", "35 prompts", "5 days" | "unspecified", "2 months free" | "20% off". */
  value: string;
  sentence: string;
}

export type SentenceHolder = "brand" | "third_party" | "generic";

export interface OfferScan {
  claims: OfferClaim[];
  /** Offer-bearing sentences skipped, by reason (attribution transparency). */
  skipped: { thirdParty: number; generic: number; question: number; negated: number; ambiguous: number };
}

const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+|a|an|one|two|three|four|five|six|seven|ten|twelve|fourteen|fifteen|thirty)`;
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, twelve: 12, fourteen: 14, fifteen: 15, thirty: 30,
};

/** Quick per-page prefilter: pages without any of these words cannot carry an offer claim. */
const OFFER_HINT_RE = /free|trial|%\s*off|discount|no[-\s]cost|give\s+(?:it\s+)?away/i;

const FREE_TIER_RE =
  /\bfree\s+(?:(?!(?:trials?|or|and|vs|versus|paid|premium|pro|business|enterprise|annual|monthly)\b)[\p{L}][\p{L}-]*\s+){0,3}?(tier|plan|version|account|edition)\b|\bfree[-\s]forever\b|\bforever[-\s]free\b/giu;
const TRIAL_LEN_RE = new RegExp(String.raw`\b(${NUM})[-\s](day|week|month)s?[-\s](?:free[-\s])?trial\b`, "giu");
const TRIAL_LEN_ALT_RE = new RegExp(String.raw`\btrial\s+(?:period\s+)?(?:of|for|lasts?|lasting)\s+(${NUM})\s+(day|week|month)s?\b`, "giu");
const GENERIC_TRIAL_RE = /\bfree\s+trial\b|\btrial\s+(?:is\s+)?free\b/giu;
const PCT_OFF_RE = /\b(\d{1,2})\s?%\s+off\b/giu;
const MONTHS_FREE_RE = new RegExp(String.raw`\b(${NUM})\s+(month|week)s?\s+free\b`, "giu");
const DURATION_RE = new RegExp(String.raw`\b(free\s+)?(for\s+)?(${NUM})\s+(full\s+|whole\s+|entire\s+)?(year|month|week|day)s?\b`, "giu");
const QUOTA_RE = /\b(\d{1,3}(?:,\d{3})+|\d+)\s+((?:(?:tracked|ai|daily|weekly|monthly|yearly|annual|one-time|free)\s+){0,2})(prompt|quer(?:y|ie)|keyword|seat|user|project|credit|search(?:e)?|report)s?\b/giu;
const QUOTA_PERIODS: Record<string, string> = {
  daily: "day", weekly: "week", monthly: "month", annual: "year", annually: "year", yearly: "year",
};

function quotaPeriod(modifiers: string, tail: string): string {
  const unit = tail.match(/^\s*(?:(?:each|every|per|a)\s+|\/\s*)(day|week|month|year)\b/i)?.[1];
  if (unit) return " per " + unit.toLowerCase();
  const period = modifiers.match(/\b(daily|weekly|monthly|annual|yearly|one-time)\b/i)?.[1]
    ?? tail.match(/^\s+(daily|weekly|monthly|annually|yearly|once|one-time)\b/i)?.[1];
  if (!period) return "";
  const normalized = QUOTA_PERIODS[period.toLowerCase()];
  return normalized ? " per " + normalized : " once";
}

/** A free offer cue that is not a content asset ("free guide", "free audit") and not part of "risk-free". */
const FREE_CUE_RE =
  /(?<![-\p{L}])free\b(?!\s+(?:[\p{L}-]+\s+){0,2}?(?:guides?|checklists?|templates?|downloads?|e-?books?|reports?|audits?|tools?|resources?|webinars?|courses?|consultations?|demos?|assessments?|analys[ie]s|scans?|graders?|checkers?|generators?|calculators?|backlinks?|traffic|content|trials?)\b)|\bno[-\s]cost\b|\bat\s+no\s+(?:cost|charge)\b|\bgive\s+(?:it\s+)?away\b/iu;
/** Strong free-offer context required before a bare number+unit counts as a free quota. */
const QUOTA_CONTEXT_RE = /\bfree\s*\(|\bfor\s+free\b|\bat\s+no\s+(?:cost|charge)\b|\bfree\s+of\s+charge\b|\bgive\s+(?:it\s+)?away\b/iu;
const NEGATION_TAIL_RE =
  /\b(?:no|not|never|without|doesn['’]?t|don['’]?t|isn['’]?t|aren['’]?t|won['’]?t|lacks?|neither|nor|zero)\b(?:\s+[\p{L}'’-]+){0,3}\s*$/iu;
const RATE_TAIL_RE = /(?:\b(?:runs?|prompts?|credits?|quer(?:y|ies)|times|per|every|each|once|twice)|[$€£]\s?\d[\d,.]*\s*[kK]?|\/)\s*$/iu;
const GENERIC_SUBJECT_RE =
  /\b(?:most|many|some|several|other|few|these|those|both|competing|rival|such)\s+(?:[\p{L}-]+\s+){0,2}?(?:tools?|platforms?|vendors?|competitors?|products?|providers?|options?|alternatives?|solutions?|apps?|services?|trackers?)\b|\bfree\s+(?:tiers|plans|versions|tools)\b/iu;
/** First person as the offer holder ("we give away", "our free tier", "access to our free tracker"), not "see our guide". */
const FIRST_PERSON_RE =
  /\b(?:we|us)\b(?:\s+[\p{L}'’]+){0,2}?\s+(?:offer|give|provide|include|have|let)\b|\bour\s+(?:[\p{L}-]+\s+){0,3}?(?:tiers?|plans?|trials?|tools?|trackers?|products?|platform|offers?|pricing|subscription)\b/iu;
const ENTITY = String.raw`[\p{Lu}][\p{L}\p{N}&+-]*(?:\.[a-z]{2,6})?(?:\s+[\p{Lu}][\p{L}\p{N}&+-]*(?:\.[a-z]{2,6})?){0,2}`;
const HOLDER_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(${ENTITY})(?:['’]s\s|\s+(?:(?:also|now|still|only|currently|already|even|actually|reportedly|recently|just|no\s+longer)\s+)?(?:offers?|has|provides?|gives?|includes?|comes\s+with|ships\s+with|lets\s+you\s+(?:try|start)|advertises?|starts?\s+(?:at|with))\b)` +
    String.raw`|\b(?:[Ww]ith|[Ff]or|[Uu]nlike|[Oo]n)\s+(${ENTITY})\s*,`,
  "gu",
);
const IGNORED_HOLDER_TOKENS = new Set(
  (
    "the a an yes no it its this that these those each every our we you your if when most many some both all their they he she " +
    "for with and but or plus also free start try get sign here there which what who why how one only just even then so now " +
    "does do did is are can will should after before during " +
    "today note tip pricing plan plans tier ai seo aeo geo llm llms cms api mcp saas b2b"
  ).split(" "),
);

function toNumber(s: string): number {
  return NUMBER_WORDS[s.toLowerCase()] ?? Number(s.replace(/,/g, ""));
}

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

function quotaUnit(raw: string): string {
  const u = raw.toLowerCase();
  if (u.startsWith("quer")) return "queries";
  if (u.startsWith("search")) return "searches";
  return `${u}s`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-sensitive whole-word matcher for proper names a page itself introduces as offer holders. */
function nameMatcher(names: string[]): RegExp | null {
  const uniq = [...new Set(names.filter((n) => n.length >= 3))];
  if (uniq.length === 0) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${uniq.map(escapeRe).join("|")})(?![\\p{L}\\p{N}])`, "u");
}

/** Case-insensitive regex for the brand's own names (brand name, domain, host label). */
export function brandMatcher(tokens: string[]): RegExp | null {
  const uniq = [...new Set(tokens.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 3))];
  if (uniq.length === 0) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${uniq.map(escapeRe).join("|")})(?![\\p{L}\\p{N}])`, "iu");
}

/** Entities a sentence names as offer holders ("X offers", "X's free tier", "With X, …"), brand excluded. */
export function offerHolders(sentence: string, brand: RegExp | null): { brand: boolean; others: string[] } {
  let isBrand = false;
  const others: string[] = [];
  for (const m of sentence.matchAll(HOLDER_RE)) {
    const tokens = (m[1] ?? m[2] ?? "").split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && IGNORED_HOLDER_TOKENS.has(tokens[0]!.toLowerCase())) tokens.shift();
    if (tokens.length === 0) continue;
    const entity = tokens.join(" ");
    if (brand?.test(entity)) isBrand = true;
    else if (!others.includes(entity)) others.push(entity);
  }
  return { brand: isBrand, others };
}

/**
 * Who makes the offer in this sentence: the site's own brand (named, or first person as the offer holder), a named
 * third party, a generic statement about "most tools", or "implicit" (no holder named — the caller resolves it from
 * the paragraph / section subject). A third-party name that is merely mentioned (engine lists such as "across
 * ChatGPT, Google Gemini and Claude") does not make the sentence third-party; only holder patterns do.
 */
export function sentenceHolder(sentence: string, brand: RegExp | null): SentenceHolder | "implicit" {
  const holders = offerHolders(sentence, brand);
  if (holders.brand) return "brand";
  if (holders.others.length > 0) return "third_party";
  if (brand?.test(sentence) || FIRST_PERSON_RE.test(sentence)) return "brand";
  if (GENERIC_SUBJECT_RE.test(sentence)) return "generic";
  return "implicit";
}

function negatedAt(sentence: string, index: number): boolean {
  return NEGATION_TAIL_RE.test(sentence.slice(Math.max(0, index - 60), index));
}

/** Offer claims in one sentence (no attribution). */
export function offerClaimsInSentence(sentence: string): { claims: OfferClaim[]; negated: number } {
  const claims: OfferClaim[] = [];
  let negated = 0;
  const push = (cls: OfferClass, value: string, index: number) => {
    if (negatedAt(sentence, index)) {
      negated++;
      return;
    }
    if (!claims.some((c) => c.class === cls && c.value === value)) claims.push({ class: cls, value, sentence });
  };

  // Trials (specific length first; a generic "free trial" only when no length is stated).
  let trialLen = false;
  for (const re of [TRIAL_LEN_RE, TRIAL_LEN_ALT_RE]) {
    for (const m of sentence.matchAll(re)) {
      trialLen = true;
      push("trial_length", plural(toNumber(m[1]!), m[2]!.toLowerCase()), m.index);
    }
  }
  if (!trialLen) for (const m of sentence.matchAll(GENERIC_TRIAL_RE)) push("trial_length", "unspecified", m.index);

  // Discounts.
  for (const m of sentence.matchAll(PCT_OFF_RE)) push("discount", `${m[1]}% off`, m.index);
  for (const m of sentence.matchAll(MONTHS_FREE_RE)) push("discount", `${plural(toNumber(m[1]!), m[2]!.toLowerCase())} free`, m.index);

  // Free tier / plan.
  let freeTier = false;
  for (const m of sentence.matchAll(FREE_TIER_RE)) {
    freeTier = true;
    push("free_tier", m[1] ? `free ${m[1].toLowerCase()}` : "free forever", m.index);
  }

  // Remaining free-offer cue once trial / discount phrases are removed.
  const residual = sentence.replace(TRIAL_LEN_RE, " ").replace(TRIAL_LEN_ALT_RE, " ").replace(GENERIC_TRIAL_RE, " ").replace(MONTHS_FREE_RE, " ");
  const freeOffer = freeTier || FREE_CUE_RE.test(residual);

  // Free for a period.
  let period = false;
  if (freeOffer) {
    for (const m of sentence.matchAll(DURATION_RE)) {
      const after = sentence.slice(m.index + m[0].length);
      const before = sentence.slice(Math.max(0, m.index - 24), m.index);
      if (/^[-\s](?:free[-\s])?trial\b/i.test(after) || /^\s+free\b/i.test(after)) continue; // trial / "N months free"
      if (!m[1] && !m[2] && RATE_TAIL_RE.test(before)) continue; // "5,300 prompt runs a month", "$149 a month"
      const anchored = Boolean(m[1] || m[2] || m[4]) || /free\b[^.]{0,20}$/i.test(before);
      if (!anchored) continue;
      period = true;
      push("free_for_period", plural(toNumber(m[3]!), m[5]!.toLowerCase()), m.index);
    }
  }

  // Keep the cue and number in one clause, preserving thousands separators.
  // "50 free credits" describes only that quantity, not other paid allowances.
  let offset = 0;
  for (const clause of sentence.split(/([;|]|,(?!\d)|\b(?:but|whereas|while|and|or)\b)/i)) {
    const start = offset;
    offset += clause.length;
    if (!/\d/.test(clause) || /\b(?:paid|premium|pro|enterprise)\b/i.test(clause)) continue;
    const freeContext = (freeTier && !!clause.match(FREE_TIER_RE)) ||
      (period && FREE_CUE_RE.test(clause)) || QUOTA_CONTEXT_RE.test(clause);
    for (const m of clause.matchAll(QUOTA_RE)) {
      if (!freeContext && !/\bfree\b/i.test(m[2]!)) continue;
      const prefix = clause.slice(Math.max(0, m.index - 40), m.index);
      const once = /\bone[- ]time\s+(?:(?:grant|bonus|allocation)\s+of\s+)?$/i.test(prefix);
      const cadence = once ? " once" : quotaPeriod(m[2]!, clause.slice(m.index + m[0].length));
      push("free_prompt_quota", `${toNumber(m[1]!)} ${quotaUnit(m[3]!)}${cadence}`, start + m.index);
    }
  }
  return { claims, negated };
}

const HEADING_LINE_RE = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+(?=["“(\[]?[\p{Lu}\d])/u;

function sentencesOfLine(line: string): string[] {
  const flat = normalizeWhitespace(stripMarkdown(line).replace(/\s*\|\s*/g, " | "));
  return flat ? flat.split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter(Boolean) : [];
}

/** Markdown → plain-text sentences (list items, table rows and headings become their own lines). */
export function splitSentences(markdown: string): string[] {
  return markdown.split("\n").flatMap((line) => sentencesOfLine(line.replace(HEADING_LINE_RE, "$1")));
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => normalizeWhitespace(stripMarkdown(c)));
}

/**
 * A data row of a comparison table with one column per tool ("| Feature | AirOps | Maintouch | … |"): each cell is
 * attributed to its column's tool, so "free tier available" under the brand's column is the brand's own claim, and
 * the same words under a competitor's column are not. The first cell is the row label ("Free Tier"), not a claim.
 */
function scanToolColumnRow(line: string, header: string[], brand: RegExp, scan: OfferScan): void {
  const cells = tableCells(line);
  for (let i = 1; i < cells.length; i++) {
    const cell = cells[i]!;
    if (!OFFER_HINT_RE.test(cell)) continue;
    const { claims, negated } = offerClaimsInSentence(cell);
    scan.skipped.negated += negated;
    if (claims.length === 0) continue;
    if (brand.test(header[i] ?? "")) scan.claims.push(...claims);
    else scan.skipped.thirdParty++;
  }
}

/** Trial / discount terms are routinely quoted for competitors in comparison posts (tables, "their 7-day trial"), so
 * these classes only count sentences that explicitly attribute the offer to the brand. */
const EXPLICIT_ONLY_CLASSES: ReadonlySet<OfferClass> = new Set<OfferClass>(["trial_length", "discount"]);
const TABLE_ROW_RE = /^\s*\|/;
/** Listicle headings name one product each: "### 2. Copy.ai", "3) Jasper AI: best for …". */
const NUMBERED_HEADING_RE = /^\s*\d{1,2}[.)]\s+(.+?)(?:\s*[:|–—]\s.*|\s+-\s.*)?$/u;
/** Sub-headings that continue the previous product's section: "What it offers", "Its pricing". */
const PRONOUN_HEADING_RE = /\b(?:it|its|they|their|them)\b/i;

/** Imperative verbs that start how-to step headings ("### 3. Track your citations"), which are not product names. */
const STEP_VERB_RE =
  /^(?:add|audit|build|check|choose|create|define|find|fix|get|identify|improve|know|make|map|measure|monitor|optimi[sz]e|publish|review|run|set|start|track|understand|update|use|write|test|plan|pick|compare|consider|focus|look|avoid|know|learn|turn|keep|connect)\b/i;

function isProductName(name: string): boolean {
  const words = name.trim().split(/\s+/);
  return words.length <= 3 && !STEP_VERB_RE.test(name.trim()) && words.every((w) => /^[\p{Lu}\d]/u.test(w) || /\.[a-z]{2,6}$/.test(w));
}

function headingSubject(text: string, brand: RegExp | null, thirdParties: RegExp | null, previous: Subject): Subject {
  if (brand?.test(text)) return "brand";
  if (thirdParties?.test(text)) return "third_party";
  const numbered = NUMBERED_HEADING_RE.exec(text);
  if (numbered && isProductName(numbered[1]!)) return "third_party";
  if (PRONOUN_HEADING_RE.test(text)) return previous;
  return null;
}

type Subject = "brand" | "third_party" | null;

/**
 * All brand-attributed offer claims in a document. Attribution, in order: a named holder in the sentence
 * ("Maintouch offers", "Profound's 7-day trial", "With Peec AI, …") → brand name / first-person holder →
 * "most tools …" generic → otherwise the current subject: the last explicit holder in the paragraph, else in the
 * section (sub-headings inherit their parent's subject; a heading naming the brand, or a third party this page
 * describes as an offer holder, sets it), defaulting to the brand — unattributed free-tier copy on the brand's own
 * blog is the brand's offer. Ambiguous contexts need an explicit brand attribution: comparison-table rows (one row
 * per tool) and trial / discount terms (EXPLICIT_ONLY_CLASSES). Questions and negations ("no free tier") are skipped.
 */
export function scanOfferCopy(markdown: string, brand: RegExp | null, attribute = true): OfferScan {
  const scan: OfferScan = { claims: [], skipped: { thirdParty: 0, generic: 0, question: 0, negated: 0, ambiguous: 0 } };
  if (!OFFER_HINT_RE.test(markdown)) return scan;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");

  let thirdParties: RegExp | null = null;
  if (attribute) {
    const names = new Set<string>();
    for (const line of lines) {
      for (const sentence of sentencesOfLine(line.replace(HEADING_LINE_RE, "$1"))) {
        for (const name of offerHolders(sentence, brand).others) names.add(name);
      }
    }
    thirdParties = nameMatcher([...names]);
  }

  /** Heading stack: [level, subject set by the heading or by explicit holders inside the section]. */
  const stack: { level: number; subject: Subject }[] = [];
  let lastHeadingSubject: Subject = null;
  const sectionSubject = (): Subject => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.subject) return stack[i]!.subject;
    return null;
  };
  /** Header cells of the current comparison table when it has one column per tool and one of them is the brand. */
  let toolColumns: string[] | null = null;
  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li]!;
    if (!TABLE_ROW_RE.test(rawLine)) toolColumns = null;
    else if (TABLE_SEPARATOR_RE.test(rawLine)) continue;
    else if (TABLE_SEPARATOR_RE.test(lines[li + 1] ?? "")) {
      const header = tableCells(rawLine);
      toolColumns = attribute && brand && header.slice(1).some((h) => brand.test(h)) ? header : null;
    } else if (toolColumns) {
      scanToolColumnRow(rawLine, toolColumns, brand!, scan);
      continue;
    }
    const heading = HEADING_LINE_RE.exec(rawLine);
    let text = rawLine;
    if (heading) {
      text = heading[1] ?? "";
      const level = /^\s*(#+)/.exec(rawLine)![1]!.length;
      const previous = sectionSubject() ?? lastHeadingSubject;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      const subject = headingSubject(text, brand, thirdParties, previous);
      stack.push({ level, subject });
      lastHeadingSubject = subject;
    }
    const tableRow = TABLE_ROW_RE.test(rawLine);
    let subject = sectionSubject();
    for (const sentence of sentencesOfLine(text)) {
      const holder = attribute ? sentenceHolder(sentence, brand) : "brand";
      if (holder === "brand" || holder === "third_party") {
        subject = holder;
        if (!tableRow && stack.length > 0) stack[stack.length - 1]!.subject = holder;
      }
      if (!OFFER_HINT_RE.test(sentence)) continue;
      const { claims, negated } = offerClaimsInSentence(sentence);
      scan.skipped.negated += negated;
      if (claims.length === 0) continue;
      if (/\?\s*$/.test(sentence)) {
        scan.skipped.question++;
        continue;
      }
      const resolved = holder === "implicit" ? (subject ?? "brand") : holder;
      if (resolved === "third_party") {
        scan.skipped.thirdParty++;
        continue;
      }
      if (resolved === "generic") {
        scan.skipped.generic++;
        continue;
      }
      const kept = holder !== "implicit" ? claims : tableRow ? [] : claims.filter((c) => !EXPLICIT_ONLY_CLASSES.has(c.class));
      if (kept.length < claims.length) scan.skipped.ambiguous++;
      scan.claims.push(...kept);
    }
  }
  return scan;
}

/* ---------------------------- analysis ---------------------------- */

export interface OfferClassFinding {
  class: OfferClass;
  label: string;
  status: "contradicted" | "consistent";
  /** Pages (of the scanned type) whose own offer copy makes this kind of claim. */
  pagesWithClaim: number;
  /** Pages with at least one claim of this class the pricing reference does not support. */
  contradictingPages: number;
  /** Contradicting page URLs, sorted. */
  urls: string[];
  /** Claimed values with the number of pages stating each (contradicting values first). */
  claimedValues: { value: string; pages: number; supported: boolean }[];
  /** What the pricing page + pricing facts say for this class (empty = nothing). */
  referenceValues: string[];
  examples: { url: string; sentence: string; value: string }[];
  explanation: string;
}

export interface PricingEvidence {
  source: "pricing_page" | "brand_fact";
  url: string;
  text: string;
  factId?: string;
}

export interface OfferReviewRow {
  pageId: string;
  url: string;
  crawledAt: string;
  evidenceHash: string;
  excerpts: { offer: string; sentence: string; reference: string[] }[];
  latest: { id: string; decision: "valid" | "expired" | "unresolved"; note: string; at: string; current: boolean } | null;
}

export interface OfferCopyFinding {
  reviews?: OfferReviewRow[];
  pricingCrawls?: { url: string; crawledAt: string }[];
  id: string;
  workspaceId: string;
  pageType: string;
  scannedPages: number;
  /** Pages with at least one contradicted claim the brand makes (union over classes). */
  affectedPages: number;
  affectedUrls: string[];
  /**
   * Pages containing contradicting offer language before attribution (competitor offers, comparison tables and generic
   * "free tiers" included) — the naive count; affectedPages is the subset where the offer is the brand's own.
   */
  pagesWithOfferLanguage: number;
  classes: OfferClassFinding[];
  pricing: {
    urls: string[];
    factIds: string[];
    /** Offer values per class found on the pricing reference. */
    offers: Record<OfferClass, string[]>;
    evidence: PricingEvidence[];
  };
  /** Offer-bearing sentences not attributed to the brand (competitor offers, generic statements, questions, negations). */
  excludedSentences: OfferScan["skipped"];
  summary: string;
  recommendation: string;
  decision: "keep_offer_copy_locked";
  routeTo: "pricing_owner";
}

export interface OfferCopyInput {
  workspaceId: string;
  pageType?: string;
  pages: { url: string; markdown: string }[];
  pricingPages: { url: string; markdown: string }[];
  pricingFacts: { id: string; statement: string; evidenceSnippet: string; sourceUrl: string }[];
  brandTokens: string[];
}

const PRICE_EVIDENCE_RE =
  /[$€£]\s?\d[\d,]*(?:\.\d+)?\s*[kK]?\s*(?:\/\s*|per\s+|a\s+)(?:mo|month|yr|year|annum|user|seat|license)\b|\bbilled\s+(?:annually|monthly|yearly)\b|\bstart(?:s|ing)?\s+at\s+[$€£]\s?\d/i;

function supported(cls: OfferClass, value: string, ref: Record<OfferClass, Set<string>>): boolean {
  const r = ref[cls];
  switch (cls) {
    case "free_tier":
      return r.size > 0;
    case "trial_length": {
      if (r.size === 0) return false;
      if (value === "unspecified") return true;
      const specific = [...r].filter((v) => v !== "unspecified");
      return specific.length === 0 || specific.includes(value);
    }
    default:
      return r.has(value);
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Pure analysis: claims on `pages` vs the pricing reference. Null when nothing contradicts (or no reference). */
export function analyzeOfferCopy(input: OfferCopyInput, excerpts = new Map<string, OfferReviewRow["excerpts"]>()): OfferCopyFinding | null {
  const pageType = input.pageType ?? "blog";
  if (input.pricingPages.length === 0 && input.pricingFacts.length === 0) return null;
  const brand = brandMatcher(input.brandTokens);

  // Pricing reference.
  const ref: Record<OfferClass, Set<string>> = {
    free_tier: new Set(), free_for_period: new Set(), free_prompt_quota: new Set(), trial_length: new Set(), discount: new Set(),
  };
  const evidence: PricingEvidence[] = [];
  const seenEvidence = new Set<string>();
  const addEvidence = (e: PricingEvidence) => {
    const k = normalizeWhitespace(e.text).toLowerCase();
    if (seenEvidence.has(k)) return;
    seenEvidence.add(k);
    evidence.push(e);
  };
  for (const p of input.pricingPages) {
    for (const sentence of splitSentences(p.markdown)) {
      if (/\?\s*$/.test(sentence)) continue;
      const { claims } = offerClaimsInSentence(sentence);
      for (const c of claims) ref[c.class].add(c.value);
      if (claims.length > 0 || PRICE_EVIDENCE_RE.test(sentence)) addEvidence({ source: "pricing_page", url: p.url, text: sentence });
    }
  }
  for (const f of input.pricingFacts) {
    let hit = PRICE_EVIDENCE_RE.test(f.statement) || PRICE_EVIDENCE_RE.test(f.evidenceSnippet);
    for (const text of [f.statement, f.evidenceSnippet]) {
      const { claims } = offerClaimsInSentence(text);
      for (const c of claims) ref[c.class].add(c.value);
      if (claims.length > 0) hit = true;
    }
    if (hit) addEvidence({ source: "brand_fact", url: f.sourceUrl, text: f.statement, factId: f.id });
  }

  // Claims per page.
  const skipped: OfferScan["skipped"] = { thirdParty: 0, generic: 0, question: 0, negated: 0, ambiguous: 0 };
  const perClass = new Map<OfferClass, Map<string, { values: Map<string, string> }>>(); // class → url → value → sentence
  for (const p of input.pages) {
    const scan = scanOfferCopy(p.markdown, brand);
    for (const k of Object.keys(skipped) as (keyof OfferScan["skipped"])[]) skipped[k] += scan.skipped[k];
    for (const c of scan.claims) {
      const byUrl = perClass.get(c.class) ?? new Map<string, { values: Map<string, string> }>();
      const entry = byUrl.get(p.url) ?? { values: new Map<string, string>() };
      if (!entry.values.has(c.value)) entry.values.set(c.value, c.sentence);
      byUrl.set(p.url, entry);
      perClass.set(c.class, byUrl);
    }
  }

  const pricingPaths = input.pricingPages.map((p) => pathOf(p.url));
  const refLabel = pricingPaths.length ? pricingPaths.join(", ") : "the pricing facts";
  const refSummary = (cls: OfferClass) => ([...ref[cls]].length ? [...ref[cls]].join(", ") : "nothing");

  const classes: OfferClassFinding[] = [];
  const affected = new Set<string>();
  for (const cls of OFFER_CLASSES) {
    const byUrl = perClass.get(cls);
    if (!byUrl || byUrl.size === 0) continue;
    const valuePages = new Map<string, number>();
    const contradicting: string[] = [];
    const examples: OfferClassFinding["examples"] = [];
    for (const [url, entry] of [...byUrl].sort((a, b) => a[0].localeCompare(b[0]))) {
      let bad = false;
      for (const [value, sentence] of entry.values) {
        valuePages.set(value, (valuePages.get(value) ?? 0) + 1);
        if (!supported(cls, value, ref)) {
          bad = true;
          const matches = excerpts.get(url) ?? [];
          matches.push({ offer: value, sentence: sentence.slice(0, 500), reference: [...ref[cls]].sort() });
          excerpts.set(url, matches);
          if (examples.length < 5 && !examples.some((e) => e.sentence === sentence)) {
            examples.push({ url, sentence: sentence.length > 280 ? `${sentence.slice(0, 279)}…` : sentence, value });
          }
        }
      }
      if (bad) contradicting.push(url);
    }
    const claimedValues = [...valuePages]
      .map(([value, n]) => ({ value, pages: n, supported: supported(cls, value, ref) }))
      .sort((a, b) => Number(a.supported) - Number(b.supported) || b.pages - a.pages || a.value.localeCompare(b.value));
    for (const u of contradicting) affected.add(u);
    const bad = claimedValues.filter((v) => !v.supported).map((v) => `"${v.value}" (${v.pages})`).join(", ");
    classes.push({
      class: cls,
      label: OFFER_CLASS_LABELS[cls],
      status: contradicting.length > 0 ? "contradicted" : "consistent",
      pagesWithClaim: byUrl.size,
      contradictingPages: contradicting.length,
      urls: contradicting,
      claimedValues,
      referenceValues: [...ref[cls]].sort(),
      examples,
      explanation:
        contradicting.length > 0
          ? `${contradicting.length} ${pageType} page(s) claim ${bad}; ${refLabel} + pricing facts state ${refSummary(cls)} for this.`
          : `${byUrl.size} ${pageType} page(s) make ${OFFER_CLASS_LABELS[cls].toLowerCase()} claims consistent with ${refLabel}.`,
    });
  }

  const contradicted = classes.filter((c) => c.status === "contradicted");
  if (contradicted.length === 0) return null;

  const affectedUrls = [...affected].sort();
  const contradictedSet = new Set(contradicted.map((c) => c.class));
  const pagesWithOfferLanguage = input.pages.filter((p) =>
    scanOfferCopy(p.markdown, brand, false).claims.some((c) => contradictedSet.has(c.class) && !supported(c.class, c.value, ref)),
  ).length;
  const offers = Object.fromEntries(OFFER_CLASSES.map((c) => [c, [...ref[c]].sort()])) as Record<OfferClass, string[]>;
  const prices = evidence.filter((e) => PRICE_EVIDENCE_RE.test(e.text)).map((e) => e.text);
  const pricingSays = [
    ...OFFER_CLASSES.filter((c) => offers[c].length).map((c) => `${c.replace(/_/g, " ")}: ${offers[c].join(", ")}`),
    ...(prices.length ? [`prices: ${prices.slice(0, 2).join(" / ")}`] : []),
  ].join("; ");
  const summary =
    `${affectedUrls.length} of ${input.pages.length} ${pageType} pages have offers to check against ${refLabel}. ` +
    `Pricing evidence includes ${pricingSays || "no matching offers"}. Missing terms alone do not establish expiry.`;
  const recommendation =
    `Keep pricing and offer copy locked during refreshes. Ask the pricing owner to check each offer’s dates, audience and terms before changing any pages.`;

  return {
    id: `offer_copy_contradiction:${input.workspaceId}`,
    workspaceId: input.workspaceId,
    pageType,
    scannedPages: input.pages.length,
    affectedPages: affectedUrls.length,
    affectedUrls,
    pagesWithOfferLanguage,
    classes,
    pricing: {
      urls: input.pricingPages.map((p) => p.url).sort(),
      factIds: input.pricingFacts.map((f) => f.id).sort(),
      offers,
      evidence: evidence.slice(0, 10),
    },
    excludedSentences: skipped,
    summary,
    recommendation,
    decision: "keep_offer_copy_locked",
    routeTo: "pricing_owner",
  };
}

/* ----------------------------- loading ----------------------------- */

async function activeProfile(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ id: brandProfiles.id, factsProfileId: brandProfiles.factsProfileId, retiredFactIds: brandProfiles.retiredFactIds, profile: brandProfiles.profile })
    .from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)))
    .orderBy(desc(brandProfiles.version))
    .limit(1);
  return row ?? null;
}

function brandTokensFor(ws: { name: string; siteUrl: string }, profile: { brandName: string; domain: string } | null): string[] {
  let host = "";
  try {
    host = new URL(ws.siteUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    // keep empty
  }
  return [profile?.brandName ?? "", profile?.domain ?? "", host, host.split(".")[0] ?? "", ws.name];
}

export async function findOfferCopyContradictions(
  db: Db,
  workspaceId: string,
  opts: { pageType?: (typeof pages.$inferSelect)["pageType"]; pageId?: string } = {},
): Promise<OfferCopyFinding | null> {
  const pageType = opts.pageType ?? "blog";
  const [ws] = await db.select({ name: workspaces.name, siteUrl: workspaces.siteUrl }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) return null;
  const profile = await activeProfile(db, workspaceId);
  const scanned = await db
      .select({ id: pages.id, url: pages.url, markdown: pages.markdown, crawledAt: pages.lastCrawledAt })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), eq(pages.pageType, pageType), opts.pageId ? eq(pages.id, opts.pageId) : undefined))
      .orderBy(pages.url);
  const pricingPages = await db
      .select({ url: pages.url, markdown: pages.markdown, crawledAt: pages.lastCrawledAt })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), or(eq(pages.pageType, "pricing"), sql`${pages.path} ~* '^/(pricing|plans)(/|$)'`)))
      .orderBy(pages.url);
  const facts = profile
      ? await db
          .select({ id: brandFacts.id, statement: brandFacts.statement, evidenceSnippet: brandFacts.evidenceSnippet, sourceUrl: brandFacts.sourceUrl })
          .from(brandFacts)
          .where(
            and(
              eq(brandFacts.brandProfileId, factsProfileIdOf(profile)),
              notInArray(brandFacts.id, profile.retiredFactIds),
              eq(brandFacts.category, "pricing"),
              eq(brandFacts.verifiedVerbatim, true),
            ),
          )
      : [];
  const excerpts = new Map<string, OfferReviewRow["excerpts"]>();
  const finding = analyzeOfferCopy({
    workspaceId,
    pageType,
    pages: scanned,
    pricingPages: pricingPages.filter((p) => !scanned.some((s) => s.url === p.url)),
    pricingFacts: facts,
    brandTokens: brandTokensFor(ws, profile?.profile ?? null),
  }, excerpts);
  if (!finding) return null;
  const affected = scanned.filter(p => excerpts.has(p.url));
  const decisions = await db.selectDistinctOn([offerReviews.pageId]).from(offerReviews)
    .where(inArray(offerReviews.pageId, affected.map(p => p.id)))
    .orderBy(offerReviews.pageId, desc(offerReviews.createdAt), desc(offerReviews.id));
  const latest = new Map(decisions.map(d => [d.pageId, d]));
  // Recrawling identical copy is harmless. A changed article, price or reference fact needs another decision.
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const reference = digest([pricingPages.map(p => [p.url, p.markdown]), facts.map(f => [f.sourceUrl, f.statement, f.evidenceSnippet]).sort()]);
  finding.pricingCrawls = pricingPages.map(p => ({ url: p.url, crawledAt: p.crawledAt.toISOString() }));
  finding.reviews = affected.map(p => {
    const d = latest.get(p.id);
    const evidenceHash = digest([p.url, p.markdown, reference, excerpts.get(p.url)]);
    return { pageId: p.id, url: p.url, crawledAt: p.crawledAt.toISOString(), evidenceHash,
      excerpts: excerpts.get(p.url)!, latest: d ? { id: d.id, decision: d.decision, note: d.note,
        at: d.createdAt.toISOString(), current: d.evidenceHash === evidenceHash } : null };
  });
  return finding;
}

/* ================================================================== */
/* 2. Cannibalization clusters                                         */
/* ================================================================== */

/** refresh_runs.error of runs replaced by a newer M1 eval round (scripts/m1-run.ts). */
export const SUPERSEDED_RUN_ERROR = "superseded by a newer M1 eval round (--fresh)";

export interface CannibalizationLink {
  source: "run_target_query" | "page_title_overlap";
  fromUrl: string;
  toUrl: string;
  candidate: string;
  matchedField: CannibalizationConflict["matchedField"];
  matchedText: string;
  similarity: number;
  tokenOverlap: number;
  runId?: string;
}

export interface CannibalizationCluster {
  /** Stable: cannibalization_cluster:<sha256(sorted urls)[0..12]>. */
  id: string;
  urls: string[];
  /** Short label: the colliding target query, else the normalized topic of the strongest title overlap. */
  topic: string;
  severity: "block";
  sources: CannibalizationLink["source"][];
  /** Target queries / titles that collide. */
  sharedQueries: string[];
  /** Competing pages' titles / headings / keywords that matched. */
  sharedHeadings: string[];
  links: CannibalizationLink[];
  runIds: string[];
  /** Live queries with impressions on two or more pages in this group. */
  observedQueries: { query: string; urls: string[] }[];
  /** First comparison page, never a recommendation to keep or redirect. */
  primaryUrl: string;
  primaryBasis: string;
  recommendation: string;
}

export function clusterId(urls: string[]): string {
  return `cannibalization_cluster:${createHash("sha256").update([...urls].sort().join("\n")).digest("hex").slice(0, 12)}`;
}

/** Union-find over link endpoints (urlKey-normalized); components with ≥ 2 URLs. */
export function clusterLinks(links: CannibalizationLink[]): { urls: string[]; links: CannibalizationLink[] }[] {
  const parent = new Map<string, string>();
  const display = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.get(c) !== r) {
      const next = parent.get(c)!;
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  const add = (url: string) => {
    const k = urlKey(url, url);
    if (!parent.has(k)) {
      parent.set(k, k);
      display.set(k, url);
    }
    return k;
  };
  for (const l of links) {
    const a = find(add(l.fromUrl));
    const b = find(add(l.toUrl));
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const groups = new Map<string, { urls: Set<string>; links: CannibalizationLink[] }>();
  for (const k of parent.keys()) {
    const r = find(k);
    const g = groups.get(r) ?? { urls: new Set<string>(), links: [] };
    g.urls.add(display.get(k)!);
    groups.set(r, g);
  }
  for (const l of links) groups.get(find(urlKey(l.fromUrl, l.fromUrl)))!.links.push(l);
  return [...groups.values()]
    .filter((g) => g.urls.size >= 2)
    .map((g) => ({ urls: [...g.urls].sort(), links: g.links }))
    .sort((a, b) => b.urls.length - a.urls.length || a.urls[0]!.localeCompare(b.urls[0]!));
}

/**
 * Topic phrase of a title / H1 for page-vs-page comparison: dates ("December 2026", "[Dec 2026 Update]"), brand
 * suffixes ("… | Maintouch"), list counts and the brand's own name are removed (shared toQueryPhrase rules). Without
 * this, "Maintouch vs HubSpot AEO (Dec 2026)" and "Maintouch vs Profound: Best AEO Dec 2026" share 5 of 7 tokens.
 */
export function topicPhrase(text: string, brand: RegExp | null): string {
  const undated = text.replace(/[[(][^\])]*\b(?:19|20)\d{2}\b[^\])]*[\])]/g, " ");
  let t = toQueryPhrase(undated);
  if (brand) t = t.replace(new RegExp(brand.source, "giu"), " ");
  return normalizeWhitespace(t.replace(/^(?:vs|versus)\s+/, ""));
}

/**
 * Block-level title/H1 overlap between pages: the shared findCannibalization (title / h1 / slug fields, block
 * threshold) on topic phrases, plus the cluster token-overlap guard (CLUSTER_MIN_TOKEN_OVERLAP). Pairs are only
 * scored when they share ≥ 2 content tokens (≥ 1 for one-token topics) — a block-level score needs that much overlap —
 * which keeps this near-linear on 200+ page sites.
 */
export function titleOverlapLinks(corpus: CannibalizationPage[], brandTokens: string[] = []): CannibalizationLink[] {
  const brand = brandMatcher(brandTokens);
  const entries = corpus.map((p) => {
    const title = topicPhrase(p.title, brand);
    const h1 = topicPhrase(p.h1, brand);
    const page: CannibalizationPage = { url: p.url, path: p.path, title, h1, headings: [], keywords: [] };
    return { page, original: p, tokens: new Set(tokenize(`${title} ${h1} ${slugText(p.path)}`)) };
  });
  const byToken = new Map<string, number[]>();
  entries.forEach((e, i) => {
    for (const t of e.tokens) {
      const list = byToken.get(t);
      if (list) list.push(i);
      else byToken.set(t, [i]);
    }
  });
  // Exact necessary condition for a kept link, from the same primitives findCannibalization scores with
  // (token Jaccard, pg_trgm trigram Jaccard, ≥ MIN_SHARED_TOKENS_FOR_OVERLAP guard), precomputed once per page:
  // some (title|h1) × (title|h1|slug) pair must reach the block threshold with token overlap ≥ CLUSTER_MIN_TOKEN_OVERLAP.
  // Only pages passing it go to findCannibalization, so a series of templated titles ("X playbook part N") stays
  // ~linear instead of re-tokenising every pair.
  const pre = (text: string) => ({ tokens: new Set(tokenize(text)), grams: trigrams(text) });
  const candSets = entries.map((e) => [e.page.title, e.page.h1].filter((t) => t.trim()).map(pre));
  const fieldSets = entries.map((e) => [e.page.title, e.page.h1, slugText(e.page.path)].filter((t) => t.trim()).map(pre));
  const jaccard = (A: Set<string>, B: Set<string>) => {
    if (A.size === 0 || B.size === 0) return { inter: 0, j: 0 };
    let inter = 0;
    for (const t of A) if (B.has(t)) inter++;
    return { inter, j: inter / (A.size + B.size - inter) };
  };
  const mayBlock = (i: number, j: number) =>
    candSets[i]!.some((c) =>
      fieldSets[j]!.some((f) => {
        const tok = jaccard(c.tokens, f.tokens);
        if (tok.inter === 0 || tok.j < CLUSTER_MIN_TOKEN_OVERLAP) return false;
        return Math.max(jaccard(c.grams, f.grams).j, tok.inter >= MIN_SHARED_TOKENS_FOR_OVERLAP ? tok.j : 0) >= DEFAULT_BLOCK_THRESHOLD;
      }),
    );
  const originalField = (p: CannibalizationPage, field: CannibalizationConflict["matchedField"], fallback: string) =>
    field === "title" ? p.title : field === "h1" ? p.h1 : field === "slug" ? slugText(p.path) : fallback;

  const byUrl = new Map(entries.map((e) => [e.page.url, e]));
  const out = new Map<string, CannibalizationLink>();
  entries.forEach((e, i) => {
    const shared = new Map<number, number>();
    for (const t of e.tokens) for (const j of byToken.get(t) ?? []) if (j !== i) shared.set(j, (shared.get(j) ?? 0) + 1);
    const need = e.tokens.size <= 1 ? 1 : 2;
    const candidates = [...shared].filter(([j, n]) => n >= Math.min(need, entries[j]!.tokens.size) && mayBlock(i, j)).map(([j]) => entries[j]!.page);
    if (candidates.length === 0) return;
    const conflicts = findCannibalization([e.page.title, e.page.h1], e.page.url, candidates);
    for (const c of conflicts) {
      if (c.severity !== "block" || c.tokenOverlap < CLUSTER_MIN_TOKEN_OVERLAP) continue;
      const [a, b] = [urlKey(e.page.url, e.page.url), urlKey(c.competingUrl, c.competingUrl)].sort();
      const key = `${a}\u0000${b}`;
      const prev = out.get(key);
      if (prev && Math.max(prev.similarity, prev.tokenOverlap) >= Math.max(c.similarity, c.tokenOverlap)) continue;
      const competing = byUrl.get(c.competingUrl)!.original;
      out.set(key, {
        source: "page_title_overlap",
        fromUrl: e.page.url,
        toUrl: c.competingUrl,
        candidate: c.candidate === e.page.title ? e.original.title : c.candidate === e.page.h1 ? e.original.h1 : c.candidate,
        matchedField: c.matchedField,
        matchedText: originalField(competing, c.matchedField, c.matchedText),
        similarity: c.similarity,
        tokenOverlap: c.tokenOverlap,
      });
    }
  });
  return [...out.values()];
}

export async function findCannibalizationClusters(db: Db, workspaceId: string): Promise<CannibalizationCluster[]> {
  // (a) Run-level target-query conflicts: latest succeeded drafting step of each non-superseded run.
  const steps = await db
    .select({
      runId: refreshRuns.id,
      pageUrl: pages.url,
      startedAt: runSteps.startedAt,
      conflicts: sql<unknown>`${runSteps.output} -> 'cannibalization' -> 'targetQueryConflicts'`,
    })
    .from(runSteps)
    .innerJoin(refreshRuns, eq(refreshRuns.id, runSteps.refreshRunId))
    .innerJoin(pages, eq(pages.id, refreshRuns.pageId))
    .where(
      and(
        eq(refreshRuns.workspaceId, workspaceId),
        eq(runSteps.step, "drafting"),
        eq(runSteps.status, "succeeded"),
        sql`${refreshRuns.error} is distinct from ${SUPERSEDED_RUN_ERROR}`,
      ),
    )
    .orderBy(desc(runSteps.startedAt));
  const links: CannibalizationLink[] = [];
  const seenRuns = new Set<string>();
  const seenLinks = new Set<string>();
  for (const s of steps) {
    if (seenRuns.has(s.runId)) continue; // older drafting attempts of the same run
    seenRuns.add(s.runId);
    if (!Array.isArray(s.conflicts)) continue;
    for (const raw of s.conflicts) {
      const parsed = CannibalizationConflictSchema.safeParse(raw);
      if (!parsed.success || parsed.data.severity !== "block") continue;
      const c = parsed.data;
      const key = `${urlKey(s.pageUrl, s.pageUrl)}\u0000${urlKey(c.competingUrl, c.competingUrl)}\u0000${c.candidate.toLowerCase()}`;
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      links.push({
        source: "run_target_query",
        fromUrl: s.pageUrl,
        toUrl: c.competingUrl,
        candidate: c.candidate,
        matchedField: c.matchedField,
        matchedText: c.matchedText,
        similarity: c.similarity,
        tokenOverlap: c.tokenOverlap,
        runId: s.runId,
      });
    }
  }

  // (b) Block-level title/H1 overlap between blog pages.
  const [blog, [ws], profile] = await Promise.all([
    db
      .select({ id: pages.id, url: pages.url, path: pages.path, title: pages.title, h1: pages.h1 })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), eq(pages.pageType, "blog"))),
    db.select({ mode: workspaces.gscMode, gscBatchId: workspaces.gscBatchId, gscLastSyncAt: workspaces.gscLastSyncAt, name: workspaces.name, siteUrl: workspaces.siteUrl }).from(workspaces).where(eq(workspaces.id, workspaceId)),
    activeProfile(db, workspaceId),
  ]);
  const brandTokens = ws ? brandTokensFor(ws, profile?.profile ?? null) : [];
  const brand = brandMatcher(brandTokens);
  links.push(...titleOverlapLinks(blog.map((p) => ({ url: p.url, path: p.path, title: p.title, h1: p.h1, headings: [] })), brandTokens));

  const groups = clusterLinks(links);
  if (groups.length === 0) return [];

  // Similar text and model-proposed queries are not observations of search traffic.
  const live = ws?.mode === "live_oauth" && searchIsCurrent(ws);
  const rows = live ? await db.select({ url: gscMetrics.url, query: gscMetrics.query })
    .from(gscMetrics)
    .where(and(eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, "live_oauth"),
      currentSearchRows(workspaceId), sql`${gscMetrics.impressions} > 0`,
      inArray(gscMetrics.url, [...new Set(groups.flatMap(g => g.urls))])))
    .groupBy(gscMetrics.url, gscMetrics.query) : [];
  const byUrl = new Map<string, string[]>();
  for (const r of rows) {
    const queries = byUrl.get(r.url) ?? [];
    queries.push(r.query);
    byUrl.set(r.url, queries);
  }
  return groups.map(({ urls, links: ls }) => {
    const byQuery = new Map<string, string[]>();
    for (const url of urls) for (const q of byUrl.get(url) ?? []) {
      const pages = byQuery.get(q) ?? [];
      pages.push(url);
      byQuery.set(q, pages);
    }
    const observedQueries = [...byQuery].filter(([, pages]) => pages.length > 1)
      .sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
      .slice(0, 5).map(([query, pages]) => ({ query, urls: pages }));
    const primaryUrl = [...urls].sort()[0]!;
    const primaryBasis = "First alphabetically for comparison";
    const sharedQueries = [...new Set(ls.map((l) => l.candidate))].sort();
    const strongest = [...ls].sort(
      (a, b) =>
        Number(b.source === "run_target_query") - Number(a.source === "run_target_query") ||
        Math.max(b.similarity, b.tokenOverlap) - Math.max(a.similarity, a.tokenOverlap),
    )[0]!;
    const topic = strongest.source === "run_target_query" ? strongest.candidate : topicPhrase(strongest.candidate, brand) || strongest.candidate;
    const sharedHeadings = [...new Set(ls.map((l) => l.matchedText))].sort();
    return {
      id: clusterId(urls),
      urls,
      topic,
      severity: "block" as const,
      sources: [...new Set(ls.map((l) => l.source))].sort(),
      sharedQueries,
      sharedHeadings,
      links: ls,
      runIds: [...new Set(ls.map((l) => l.runId).filter((r): r is string => typeof r === "string"))].sort(),
      primaryUrl,
      primaryBasis,
      observedQueries,
      recommendation: (observedQueries.length
        ? "Some pages appeared for the same searches in the latest sync."
        : live ? "No shared searches were found in the latest sync." : "Shared searches have not been established with current Search Console data.") +
        " Compare the reader’s goal on each page. Different goals can justify similar wording. Check search performance before making changes.",
    };
  });
}
