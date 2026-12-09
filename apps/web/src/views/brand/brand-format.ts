/**
 * Pure display helpers for the Brand & rules view: rule payloads, site findings, locks and versions in plain
 * sentences. Inputs are the API's JSON (docs/m2-api.md); unknown values degrade to humanized text, never throw.
 */
import type { FactCategory, RejectionReason } from "@maintouch/shared";
import { humanize, int, pathOf } from "$lib/format";

/** Link text for a site URL: its path, or the host for the home page ("/" alone is too small to click). */
export function linkLabel(url: string): string {
  const path = pathOf(url);
  if (path !== "/") return path;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Voice excerpts keep their Markdown heading marks ("# Where marketers…"); drop them for display. */
export function stripHeadingMarks(text: string): string {
  return text.replace(/^\s*#{1,6}\s+/, "");
}

/* ------------------------------------------------------------------ */
/* Rules                                                               */
/* ------------------------------------------------------------------ */

const REASON_LABELS: Record<RejectionReason, string> = {
  factual_error: "Factual error",
  off_brand_voice: "Off-brand voice",
  wrong_intent: "Wrong intent",
  unverified_claim: "Unverified claim",
  locked_cta_touched: "Locked CTA touched",
  too_aggressive: "Too aggressive",
  cannibalization_risk: "Cannibalization risk",
};

export function reasonLabel(code: string | null | undefined): string {
  if (!code) return "Unknown reason";
  return (REASON_LABELS as Record<string, string>)[code] ?? humanize(code);
}

const RULE_TYPE_LABELS: Record<string, string> = {
  banned_claim: "Banned claim",
  locked_section: "Locked section",
  voice_guideline: "Voice guideline",
  drafting_guideline: "Drafting guideline",
  cannibalization_guideline: "Cannibalization guideline",
};

export function ruleTypeLabel(type: string | null | undefined): string {
  if (!type) return "Rule";
  return RULE_TYPE_LABELS[type] ?? humanize(type);
}

const REGEX_LIKE = /^\/[\s\S]+\/[a-z]*$/;

export function isRegexPattern(pattern: string): boolean {
  return REGEX_LIKE.test(pattern.trim());
}

export interface PayloadProse {
  /** What accepting the rule changes, as one sentence. */
  summary: string;
  /** The verbatim text the rule adds (phrase, pattern, guideline or lock reason). */
  quoted: string | null;
  /** True when it is quoted as a regular expression (render in mono). */
  quotedIsPattern: boolean;
  /** True when a deterministic invariant enforces it once it is in the active profile. */
  enforced: boolean;
  /** How the rule is enforced once accepted. */
  enforcement: string;
  /** False when the payload is not machine-applicable (the API answers 422 on accept). */
  applicable: boolean;
}

function str(o: Record<string, unknown>, key: string): string | null {
  const v = o[key];
  return typeof v === "string" && v.trim() ? v : null;
}

const GUIDANCE_ONLY = "Guidance only: the drafter and the judge read it, and no automatic check enforces it.";

const GUIDELINE_SUMMARIES: Record<string, string> = {
  drafting_guideline: "Adds a drafting guideline to the voice guidelines the drafter follows.",
  cannibalization_guideline: "Adds a cannibalization guideline to the voice guidelines the drafter follows.",
};

/**
 * The rule payload (`rulePayload`, a discriminated union on `op`) as prose. `ruleType` refines the wording for
 * guidelines: drafting and cannibalization guidelines share the add_voice_guideline payload.
 */
export function describeRulePayload(payload: unknown, ruleType?: string | null): PayloadProse {
  const notApplicable: PayloadProse = {
    summary: "This rule has no machine-applicable change, so it can't be accepted.",
    quoted: null,
    quotedIsPattern: false,
    enforced: false,
    enforcement: "Dismiss it. The regression eval case stays either way.",
    applicable: false,
  };
  if (typeof payload !== "object" || payload === null) return notApplicable;
  const p = payload as Record<string, unknown>;
  switch (p.op) {
    case "add_banned_claim": {
      const pattern = str(p, "pattern");
      if (!pattern) return notApplicable;
      const regex = isRegexPattern(pattern);
      return {
        summary: regex ? "Bans a pattern (regular expression) in every future draft." : "Bans this phrase in every future draft.",
        quoted: pattern,
        quotedIsPattern: regex,
        enforced: true,
        enforcement: "The banned-claims check blocks any edit that contains it.",
        applicable: true,
      };
    }
    case "add_locked_section": {
      const path = str(p, "path");
      const anchor = str(p, "anchor");
      if (!path || !anchor) return notApplicable;
      return {
        summary: `Locks section #${anchor} on ${path}, so the agent can't edit it again.`,
        quoted: str(p, "reason"),
        quotedIsPattern: false,
        enforced: true,
        enforcement: "The locked-content check blocks any edit to it.",
        applicable: true,
      };
    }
    case "add_locked_page": {
      const path = str(p, "path");
      if (!path) return notApplicable;
      return {
        summary: `Locks the page ${path}, so no refresh run can edit it.`,
        quoted: null,
        quotedIsPattern: false,
        enforced: true,
        enforcement: "The locked-content check blocks every edit on it.",
        applicable: true,
      };
    }
    case "add_voice_guideline": {
      const text = str(p, "text");
      if (!text) return notApplicable;
      return {
        summary: (ruleType && GUIDELINE_SUMMARIES[ruleType]) || "Adds a writing guideline to the brand voice.",
        quoted: text,
        quotedIsPattern: false,
        enforced: false,
        enforcement: GUIDANCE_ONLY,
        applicable: true,
      };
    }
    case "add_competitor_framing": {
      const text = str(p, "text");
      if (!text) return notApplicable;
      return {
        summary: "Adds a rule for how competitors are framed.",
        quoted: text,
        quotedIsPattern: false,
        enforced: false,
        enforcement: GUIDANCE_ONLY,
        applicable: true,
      };
    }
    default:
      return notApplicable;
  }
}

export interface RuleDirective {
  /** The rule as an instruction to the agent, e.g. "Never make this claim". */
  text: string;
  /** The words the rule is about (a phrase, pattern or guideline), quoted under the instruction. */
  quote: string | null;
  /** True when `quote` is a regular expression (render as code). */
  pattern: boolean;
}

const GUIDELINE_DIRECTIVES: Record<string, string> = {
  drafting_guideline: "Follow this drafting guideline",
  cannibalization_guideline: "Follow this guideline so pages don't compete",
};

/**
 * What the reviewer is deciding, said as the instruction the agent would follow. Leads the rule row: the rule text
 * comes before where it came from (research-products.md, "Brand and rules").
 */
export function ruleDirective(payload: unknown, ruleType?: string | null, sectionHeading?: string | null): RuleDirective {
  const none: RuleDirective = { text: "This rule has no change the agent can apply", quote: null, pattern: false };
  if (typeof payload !== "object" || payload === null) return none;
  const p = payload as Record<string, unknown>;
  switch (p.op) {
    case "add_banned_claim": {
      const pattern = str(p, "pattern");
      if (!pattern) return none;
      return isRegexPattern(pattern)
        ? { text: "Never write anything that matches this pattern", quote: pattern, pattern: true }
        : { text: "Never make this claim", quote: pattern, pattern: false };
    }
    case "add_locked_section": {
      const path = str(p, "path");
      const anchor = str(p, "anchor");
      if (!path || !anchor) return none;
      const heading = sectionHeading?.trim();
      return { text: `Never edit ${heading ? `“${heading}”` : `section #${anchor}`} on ${path} again`, quote: null, pattern: false };
    }
    case "add_locked_page": {
      const path = str(p, "path");
      return path ? { text: `Never edit ${path} again`, quote: null, pattern: false } : none;
    }
    case "add_voice_guideline": {
      const text = str(p, "text");
      if (!text) return none;
      return { text: (ruleType && GUIDELINE_DIRECTIVES[ruleType]) || "Follow this voice guideline", quote: text, pattern: false };
    }
    case "add_competitor_framing": {
      const text = str(p, "text");
      return text ? { text: "Frame competitors this way", quote: text, pattern: false } : none;
    }
    default:
      return none;
  }
}

/* ------------------------------------------------------------------ */
/* Offer-copy finding                                                  */
/* ------------------------------------------------------------------ */

const DECISIONS: Record<string, string> = { keep_offer_copy_locked: "Offer copy stays locked" };
const OWNERS: Record<string, string> = { pricing_owner: "the pricing owner", content_owner: "the content owner" };

/** "Offer copy stays locked; routed to the pricing owner". */
export function decisionProse(decision: string | null | undefined, routeTo: string | null | undefined): string {
  const d = decision ? (DECISIONS[decision] ?? humanize(decision)) : null;
  const r = routeTo ? (OWNERS[routeTo] ?? humanize(routeTo).toLowerCase()) : null;
  if (d && r) return `${d}; routed to ${r}`;
  return d ?? (r ? `Routed to ${r}` : "No decision recorded");
}

/** "The pricing owner", for a routeTo code. */
export function ownerLabel(routeTo: string | null | undefined): string {
  if (!routeTo) return "No owner recorded";
  const o = OWNERS[routeTo] ?? humanize(routeTo).toLowerCase();
  return o.charAt(0).toUpperCase() + o.slice(1);
}

/** What the decision means for refresh runs, in a sentence. */
export function decisionMeaning(decision: string | null | undefined): string {
  if (decision === "keep_offer_copy_locked") {
    return "Offer copy stays locked in refresh runs: the locked-content check blocks any edit to these lines.";
  }
  return decision ? `${humanize(decision)}.` : "No decision recorded.";
}

/** The one site-level fix the owner makes for an offer-copy contradiction. */
export function offerNextStep(affected: number, pageWord: string, pricingPath: string): string {
  return (
    `Update the offer lines on the ${int(affected)} ${pageWord} in one coordinated edit so they match ${pricingPath}. ` +
    `If ${pricingPath} is what's out of date, add the missing offer there and to the fact store first.`
  );
}

export interface ExampleSentence {
  url: string;
  sentence: string;
  /** Claimed values found in this sentence, across all offer classes, in first-seen order. */
  values: string[];
}

/** Example sentences across offer classes, deduplicated by (url, sentence), keeping first-seen order. */
export function dedupeExamples(classes: readonly { examples: readonly { url: string; sentence: string; value: string }[] }[]): ExampleSentence[] {
  const byKey = new Map<string, ExampleSentence>();
  for (const c of classes) {
    for (const ex of c.examples) {
      const key = `${ex.url}\n${ex.sentence}`;
      const hit = byKey.get(key);
      if (hit) {
        if (!hit.values.includes(ex.value)) hit.values.push(ex.value);
      } else {
        byKey.set(key, { url: ex.url, sentence: ex.sentence, values: [ex.value] });
      }
    }
  }
  return [...byKey.values()];
}

export interface Segment {
  text: string;
  mark: boolean;
}

/** Split `text` into segments, marking case-insensitive literal occurrences of any value (longest match wins). */
export function highlightSegments(text: string, values: readonly string[]): Segment[] {
  const needles = [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!needles.length || !text) return text ? [{ text, mark: false }] : [];
  const escaped = needles.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) out.push({ text: text.slice(last, i), mark: false });
    out.push({ text: m[0], mark: true });
    last = i + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), mark: false });
  return out;
}

const EXCLUDED_LABELS: Record<string, [string, string]> = {
  thirdParty: ["about a competitor", "about competitors"],
  generic: ["generic remark", "generic remarks"],
  question: ["question", "questions"],
  negated: ["negated line", "negated lines"],
  ambiguous: ["ambiguous holder", "ambiguous holders"],
};

/** Offer sentences the detector skipped, as "58 about competitors, 17 negated lines, …" (zeros dropped, largest first). */
export function excludedSummary(excluded: Record<string, number> | null | undefined): string {
  if (!excluded) return "";
  return Object.entries(excluded)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      const [one, many] = EXCLUDED_LABELS[k] ?? [humanize(k).toLowerCase(), humanize(k).toLowerCase()];
      return `${int(n)} ${n === 1 ? one : many}`;
    })
    .join(", ");
}

/* ------------------------------------------------------------------ */
/* Cannibalization clusters                                            */
/* ------------------------------------------------------------------ */

const CLUSTER_SOURCES: Record<string, string> = {
  run_target_query: "Run conflict",
  page_title_overlap: "Title overlap",
};

export function clusterSourceLabel(source: string): string {
  return CLUSTER_SOURCES[source] ?? humanize(source);
}

/** How strong the cluster's evidence is: a refresh run hitting it beats a title overlap alone. */
export function clusterEvidence(sources: readonly string[]): { strength: "run" | "title"; note: string } {
  if (sources.includes("run_target_query")) {
    return { strength: "run", note: "A refresh run's target query collided with one of these pages. That is the stronger signal." };
  }
  return {
    strength: "title",
    note: "Only titles or headings overlap, and no refresh run has collided with these pages yet. Check that they really share an intent.",
  };
}

const MATCHED_FIELDS: Record<string, string> = {
  keyword: "target keyword",
  slug: "URL slug",
  h1: "H1",
  title: "title tag",
  heading: "heading",
};

export function matchedFieldLabel(field: string): string {
  return MATCHED_FIELDS[field] ?? humanize(field).toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Locks                                                               */
/* ------------------------------------------------------------------ */

/** A `lockedPages[].reasons` entry from `GET …/brand/locked` as prose. */
export function lockReasonProse(reason: string): string {
  if (reason === "auto_locked_path") return "Core path, always locked";
  if (reason === "brand_profile") return "Listed in the brand profile";
  if (reason === "page_flag") return "Flagged at crawl";
  if (reason.startsWith("page_flag:")) {
    const detail = reason
      .slice("page_flag:".length)
      .replace(/^\s*auto-locked:\s*/i, "")
      .trim();
    return detail ? `Flagged at crawl: ${detail}` : "Flagged at crawl";
  }
  return humanize(reason);
}

/* ------------------------------------------------------------------ */
/* Brand profile versions                                              */
/* ------------------------------------------------------------------ */

const COUNT_LABELS: Record<string, [string, string]> = {
  bannedClaims: ["banned claim", "banned claims"],
  allowedClaims: ["allowed claim", "allowed claims"],
  voiceGuidelines: ["voice guideline", "voice guidelines"],
  competitorFraming: ["competitor-framing rule", "competitor-framing rules"],
  lockedPages: ["locked page", "locked pages"],
  lockedSections: ["locked section", "locked sections"],
};

/** What changed between two versions' `counts`, as "+1 banned claim", "−2 voice guidelines". */
export function versionDelta(prev: Record<string, number> | null | undefined, next: Record<string, number>): string[] {
  if (!prev) return [];
  const out: string[] = [];
  for (const key of Object.keys(next)) {
    const d = (next[key] ?? 0) - (prev[key] ?? 0);
    if (d === 0) continue;
    const [one, many] = COUNT_LABELS[key] ?? [humanize(key).toLowerCase(), humanize(key).toLowerCase()];
    out.push(`${d > 0 ? "+" : "−"}${int(Math.abs(d))} ${Math.abs(d) === 1 ? one : many}`);
  }
  return out;
}

/** `changeNote` written by rule acceptance: "accepted proposed rule <id> (<reason>): <text>". */
export function parseChangeNote(note: string | null | undefined): { ruleId: string; reasonCode: string; text: string } | null {
  if (!note) return null;
  const m = /^accepted proposed rule ([0-9a-f-]{36}) \(([a-z_]+)\):\s*([\s\S]*)$/i.exec(note.trim());
  if (!m) return null;
  return { ruleId: m[1]!, reasonCode: m[2]!, text: m[3]!.trim() };
}

/* ------------------------------------------------------------------ */
/* Facts                                                               */
/* ------------------------------------------------------------------ */

const FACT_CATEGORY_LABELS: Record<FactCategory, string> = {
  product_capability: "Product capability",
  integration: "Integration",
  customer: "Customer",
  positioning: "Positioning",
  pricing: "Pricing",
  metric: "Metric",
  company: "Company",
  competitor: "Competitor",
};

export function factCategoryLabel(category: string): string {
  return (FACT_CATEGORY_LABELS as Record<string, string>)[category] ?? humanize(category);
}
