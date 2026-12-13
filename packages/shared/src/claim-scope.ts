/** Conservative English review signals. These can request a human decision, never verify text. */
import { planEvidenceWarning } from "./plan-evidence.js";
import type { ClaimVerification, RefreshHunk } from "./schemas.js";
import { maskMarkdownCode, normalizeForMatch, stripMarkdown } from "./text.js";

const plain = (text: string) => stripMarkdown(maskMarkdownCode(text));
const normalized = (text: string) => normalizeForMatch(plain(text)).replace(/[.!?;]+$/, "");
const words = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
const FIXES = /\b(?:technical (?:seo )?(?:fixes|changes|updates)|one-click fixes|fix(?:es|ing)? (?:broken )?metadata)\b/;
const REVIEW = /\b(?:humans? (?:reviews?|reviewers?|approval|sign[- ]off|approves?)|(?:editors?|moderators?|reviewers?|person|people|staff member) (?:checks?|reviews?|approves?|vets?|signs? off)|(?:checked|reviewed|approved) by (?:an? )?(?:human|person|editor|moderator|reviewer))\b/;
const BROAD = /\b(?:anything|everything|all (?:changes|updates|fixes|work|submissions|uploads)|every (?:change|update|fix|submission|upload))\b/;
const LIMITS = /\b(?:up to|at most|at least|starting (?:at|from)|starts? (?:at|from)|as low as|from(?= *[$£€₹])|(?:when |if )?(?:billed |paid )?annually|annual billing|annual plans? only|per (?:user|seat))\b/g;
const PLAN = /\b(?:free|starter|basic|standard|plus|pro|premium|business|enterprise|team|growth|professional|unlimited)\b/g;
const PLAN_CONTEXT = /\b(?:plans?|tiers?|customers?|users?|subscribers?|accounts?|members?)\b/;
const NEGATED = /\b(?:no|without|does not require|doesn't require|do not need|don't need) (?:a |an |any )?((?:sales |credit |setup |additional |extra )?[\p{L}-]+)/u;
const UNIVERSAL = /\b(?:most|always|never|only|everyone|everybody|guarantee[sd]?|all (?:customers|plans|users|tiers)|every (?:customer|plan|user|tier))\b/;
const COMPARISON = /\b(?:(?:faster|slower|cheaper|better|higher|lower|more reliable|more accurate|more efficient) than|fastest|cheapest|highest[- ]rated|industry[- ]leading|market[- ]leading)\b/;

function assertion(text: string): string | undefined {
  // Instructions, upper bounds, and "the most upside" are common in editorial copy.
  const declarative = text
    .replace(/^(?:always|never|only) (?:check|verify|use|select|choose|review|add|include|run|keep|publish|share|click|read|write|update|change|send)\b/, "")
    .replace(/\b(?:(?:at|the|get the|make the) most|not only|only (?:if|when|after|then|with|for)|instead of only)\b/g, "");
  return declarative.match(UNIVERSAL)?.[0] ?? declarative.match(COMPARISON)?.[0];
}

function planNames(text: string): string[] {
  if (!PLAN_CONTEXT.test(text)) return [];
  return [...text.matchAll(PLAN)]
    .filter((m) => /^(?: (?:plans?|tiers?|customers?|users?|subscribers?|accounts?|members?|and|or)\b|$)/.test(text.slice(m.index + m[0].length))
      || /(?:plan|tier) $/.test(text.slice(0, m.index)))
    .map((m) => m[0]);
}

function billingPeriod(text: string): string | undefined {
  const period = text.match(/(?:\/\s*|\bper )((?:mo(?:nth)?|yr|year))\b|\b(monthly|yearly|annually)\b/);
  if (!period) return undefined;
  return (period[1] ?? period[2])!.startsWith("mo") ? "month" : "year";
}

function technicalReview(text: string, draft: string): boolean {
  return REVIEW.test(text) && (FIXES.test(text) || (BROAD.test(text) && FIXES.test(draft)));
}

function broadReview(text: string) {
  return REVIEW.test(text) && BROAD.test(text);
}

/** Only a few interchangeable verbs. The subject, quantity, negation, object and conditions
 * must all remain identical. This does not clear an existing verifier warning. */
function sameMajority(text: string, originals: string[]): boolean {
  const canonical = (value: string) => value
    .replace(/\bcome in (?=(?:by|via|online|through|from)\b)/g, "arrive ")
    .replace(/\bsign up (?=(?:by|via|online|through|for|at)\b)/g, "register ");
  return text.startsWith("most ") && originals.some(original =>
    original.startsWith("most ") && canonical(original) === canonical(text));
}

/** A real quotation may still refer to a different audience, obligation or product. */
export function scopeMismatch(claim: string, snippet: string, draft: string): string | null {
  const text = normalized(claim);
  const quote = normalized(snippet);
  if (technicalReview(text, normalized(draft)) && !FIXES.test(quote)) {
    return "The quote does not say whether a human reviews technical fixes. Confirm which changes it covers.";
  }
  if (broadReview(text) && !quote.includes(normalized(draft)) &&
      !sentences(snippet).some(part => normalized(part) === text)) {
    return "The quote may cover a narrower review process. Name the work a person actually checks before promising review of everything.";
  }
  const stated = planNames(text);
  const supported = planNames(quote);
  const absent = stated.find((name) => !supported.includes(name));
  if (absent || (supported.length && !stated.length)) {
    return `The claim covers ${stated.join(' and ') || 'an unspecified plan'}. The quote names ${supported.join(' and ') || 'no matching plan'}. Confirm who has access.`;
  }
  const period = billingPeriod(text);
  if (period && billingPeriod(quote) !== period && /[$€£₹¥]|\b(?:price|cost|billed|billing)\b/.test(text)) {
    return `The quote does not confirm this price per ${period}. Check the billing period.`;
  }
  if (/\d/.test(text)) {
    for (const limit of quote.match(LIMITS) ?? []) {
      const startingPrice = /^(?:start|as low as|from)/.test(limit);
      if (startingPrice && (!/[$€£₹¥]/.test(text) || /\b(?:starts? (?:at|from)|starting (?:at|from)|from|as low as)\b/.test(text))) continue;
      if (!text.includes(limit) && (limit !== "annually" || /\b(?:free|discount|save|off)\b/.test(text))) {
        return `The quote includes “${limit}”. Check that the draft keeps this condition.`;
      }
    }
  }
  const excluded = text.match(NEGATED)?.[1];
  if (excluded && quote.match(NEGATED)?.[1] !== excluded) {
    return "The quote does not confirm the absence of “" + excluded + "”. Verify that condition separately.";
  }
  if (/\b(?:not|cannot|can't|doesn't|don't|isn't|aren't)\b/.test(quote) &&
      !/\b(?:not|cannot|can't|doesn't|don't|isn't|aren't)\b/.test(text) && !quote.includes(text)) {
    return "The quote contains a limitation or denial. Confirm the capability before approving.";
  }
  const signal = assertion(text);
  if (signal && !quote.includes(text)) {
    return `The quote does not state the full “${signal}” claim. Check the subject and strength of the wording.`;
  }
  const integration = text.match(/\b(?:integrates? with|connects? to|syncs? with) ([\p{L}\p{N}-]+)/u)?.[1];
  if (integration && !["a", "the", "your", "our"].includes(integration) && !words(quote).includes(integration)) {
    return `The quote does not name the claimed integration with “${integration}”.`;
  }
  return null;
}

function sentences(text: string): string[] {
  return plain(text).split(/(?<=[.!?;])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
}

/** Match a retained statistic to the sentence that originally dated it, even across a rephrase. */
function measurements(text: string) {
  const values = [...text.matchAll(/\b(\d+(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/g)].map(m => `${m[1]}%`);
  for (const match of text.matchAll(/(?<![$£€₹.,\w])(\d{1,3}(?:,\d{3})+|\d+)\s+(responses|participants|visits|subscribers|respondents|users|customers|entries|members|orders|households|people|attendees)\b/g)) {
    values.push(match[1]!.replaceAll(",", "") + " " + match[2]);
  }
  return values;
}

const YEARS = /\b(?:19|20)\d{2}\b/g;
function displacedYear(before: string[], text: string): string | undefined {
  const values = measurements(text);
  if (!values.length) return;
  const currentYears: readonly string[] = text.match(YEARS) ?? [];
  for (const original of before) {
    const originalYears = original.match(YEARS);
    if (originalYears?.length !== 1) continue;
    const year = originalYears[0]!;
    if (!currentYears.includes(year) && measurements(original).some(value => values.includes(value))) return year;
  }
}

function covers(sentence: string, claim: string): boolean {
  return sentence === claim || (claim.length >= 12 && sentence.includes(claim)) ||
    (sentence.length >= 12 && claim.includes(sentence));
}

/** Return a single warning per changed sentence, even when it trips multiple checks. */
export function missedScopeClaims(hunk: RefreshHunk, hunkIndex: number, claims: ClaimVerification[]): ClaimVerification[] {
  const before = sentences(hunk.originalText).map(normalized);
  const unchanged = new Set(before);
  const draft = normalized(hunk.proposedText);
  const covered = claims.map((c) => normalized(c.claim));
  const extra: ClaimVerification[] = [];
  for (const sentence of sentences(hunk.proposedText)) {
    const text = normalized(sentence);
    if (!text || unchanged.has(text) || sentence.endsWith("?")) continue;
    unchanged.add(text);
    // An unchanged clause must not hide a second, newly added assertion.
    const pieces = text.split(/,\s+(?:(?:and|but)\s+)?|\s+(?:and|but)\s+(?=(?:most|every|all|only|never|always)\b)/u);
    const fresh = pieces.find(part => {
      const word = assertion(part);
      if (!word) return false;
      if (pieces.length > 1 && part.length >= 12 && before.some(old => old.includes(part))) return false;
      if (word === "most" && sameMajority(part, before)) return false;
      return !covered.some(claim => covers(part, claim) && assertion(claim) === word);
    });
    const signal = fresh ? assertion(fresh) : undefined;
    const bundle = planEvidenceWarning(sentence, claims);
    const approval = broadReview(text) || technicalReview(text, draft);
    let reason: string | undefined;
    const year = displacedYear(before, text);
    if (year) {
      reason = "The original dated this statistic to " + year + ". Restore the year or check for newer evidence.";
    } else if (bundle) {
      reason = bundle;
    } else if (signal) {
      reason = `Check the “${signal}” wording. No source was tied to this assertion.`;
    } else if (technicalReview(text, draft)) {
      reason = "Confirm whether human review also covers technical fixes.";
    } else if (broadReview(text)) {
      reason = "Check which actions a person reviews. A promise covering everything needs a source.";
    } else if (/\d/.test(text)) {
      for (const original of before) {
        const removed = original.match(LIMITS)?.find((limit) => !text.includes(limit));
        if (removed && normalizeForMatch(original.replace(removed, "")) === text) {
          reason = `The original said “${removed}”. Confirm the figure still holds without that condition.`;
          break;
        }
      }
    }
    if (!reason || covered.some((claim, index) => {
      if (year) return claim === text && (claims[index]!.status !== "verified" ||
        (!!text.match(YEARS) && normalized(claims[index]!.evidenceSnippet ?? "").includes(text)));
      if (bundle) return claim === text && claims[index]!.status !== "verified";
      if (signal) return claim === text;
      if (approval && !signal) return (broadReview(claim) || technicalReview(claim, draft)) &&
        (covers(text, claim) || claims[index]!.status !== "verified" && BROAD.test(claim) && BROAD.test(text));
      return covers(text, claim);
    })) continue;
    extra.push({
      hunkIndex, claim: sentence, claimType: year ? "date" : "other", status: "needs_review", factId: null, sourceUrl: null,
      evidenceSnippet: null, reasoning: reason, evidenceVerbatim: false, downgradedFrom: null, origin: "deterministic",
    });
  }
  return extra;
}
