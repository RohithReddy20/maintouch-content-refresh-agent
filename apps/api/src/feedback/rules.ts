/**
 * Rejection → Brand Profile rule (product spec §2.4 "Rejection-to-Rule Feedback Loop").
 *
 * `proposeRule` is deterministic: the same rejection always yields the same rule, and every rule is concrete
 * enough to test. Rules that a deterministic invariant can enforce (banned claims → invariant 5, locked sections →
 * invariant 3) are preferred; judgement calls (voice, intent, aggressiveness, cannibalization) become guidelines
 * that only the drafter prompt and the LLM judge see. Accepting a rule writes a NEW brand_profiles version — the
 * previous version stays queryable, and runs pinned to it keep using it.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BrandProfileSchema,
  compileBannedClaim,
  newHeadingsIntroduced,
  normalizeForMatch,
  stripMarkdown,
  tokenize,
  type BrandProfile,
  type CannibalizationConflict,
  type ClaimVerification,
  type InvariantId,
  type RefreshHunk,
  type RejectionReason,
} from "@maintouch/shared";
import { brandProfiles, proposedRules, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { factsProfileIdOf } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { ReviewError } from "./errors.js";

export { ReviewError } from "./errors.js";

export type ProposedRuleRow = typeof proposedRules.$inferSelect;

/* ------------------------------------------------------------------ */
/* Payload                                                             */
/* ------------------------------------------------------------------ */

export const ProposedRulePayloadSchema = z.discriminatedUnion("op", [
  /** Literal phrase (case/whitespace/punctuation-insensitive) or "/regex/flags", compiled by shared compileBannedClaim. */
  z.object({ op: z.literal("add_banned_claim"), pattern: z.string().min(1) }),
  z.object({ op: z.literal("add_locked_section"), path: z.string().min(1), anchor: z.string().min(1), reason: z.string() }),
  z.object({ op: z.literal("add_locked_page"), path: z.string().min(1) }),
  z.object({ op: z.literal("add_voice_guideline"), text: z.string().min(1) }),
  z.object({ op: z.literal("add_competitor_framing"), text: z.string().min(1) }),
]);
export type ProposedRulePayload = z.infer<typeof ProposedRulePayloadSchema>;

/** The deterministic invariant that enforces a rule once it is in the active profile (null = judge/drafter only). */
export function deterministicCheckFor(payload: ProposedRulePayload): InvariantId | null {
  switch (payload.op) {
    case "add_banned_claim":
      return "banned_claims";
    case "add_locked_section":
    case "add_locked_page":
      return "locked_content_untouched";
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Phrase helpers                                                      */
/* ------------------------------------------------------------------ */

const MIN_PHRASE_CHARS = 12;
const MIN_PHRASE_WORDS = 3;
const MAX_PHRASE_CHARS = 240;
/** Share of a claim's tokens a proposedText sentence must contain to count as "the sentence stating that claim". */
const MIN_SENTENCE_OVERLAP = 0.34;

const REGEX_LIKE = /^\/[\s\S]+\/[a-z]*$/;

function cleanPhrase(s: string): string {
  let p = s.replace(/\s+/g, " ").trim();
  p = p.replace(/^["'“”‘’`*_\s]+/, "").replace(/["'“”‘’`*_.,;:!?\s]+$/, "");
  if (p.length > MAX_PHRASE_CHARS) {
    const cut = p.lastIndexOf(" ", MAX_PHRASE_CHARS);
    p = p.slice(0, cut > MIN_PHRASE_CHARS ? cut : MAX_PHRASE_CHARS);
  }
  return p;
}

/** Plain-text sentences of a Markdown fragment (same split as the claim layer's sentenceContaining). */
function sentencesOf(md: string): string[] {
  return stripMarkdown(md)
    .split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'“(])|\n+/u)
    .map(cleanPhrase)
    .filter((s) => s.length > 0);
}

function phraseIn(text: string, phrase: string): boolean {
  const m = compileBannedClaim(phrase);
  return m !== null && m.match(text) !== null;
}

function isSpecific(phrase: string): boolean {
  return phrase.length >= MIN_PHRASE_CHARS && phrase.split(" ").length >= MIN_PHRASE_WORDS;
}

/** A phrase can be banned for this hunk when it is specific, introduced by proposedText and absent from originalText. */
function bannable(hunk: RefreshHunk, phrase: string): boolean {
  return isSpecific(phrase) && phraseIn(hunk.proposedText, phrase) && !phraseIn(hunk.originalText, phrase);
}

/** Sentences the hunk adds (present in proposedText, absent from originalText). */
function newSentences(hunk: RefreshHunk): string[] {
  return sentencesOf(hunk.proposedText).filter((s) => !phraseIn(hunk.originalText, s));
}

/** The sentence covering the largest share of `reference`'s tokens (ties → earliest), or null below the threshold. */
function bestSentence(sentences: string[], reference: string, min = MIN_SENTENCE_OVERLAP): string | null {
  const ref = new Set(tokenize(reference));
  if (ref.size === 0) return null;
  let best: { s: string; score: number } | null = null;
  for (const s of sentences) {
    const toks = new Set(tokenize(s));
    let shared = 0;
    for (const t of ref) if (toks.has(t)) shared++;
    const score = shared / ref.size;
    if (score >= min && (!best || score > best.score)) best = { s, score };
  }
  return best?.s ?? null;
}

/** Explicitly quoted phrases in a reviewer/judge note ("…", “…”, `…`). */
function quotedPhrases(text: string): string[] {
  return [...text.matchAll(/["“”`]([^"“”`\n]{4,400})["“”`]/g)].map((m) => cleanPhrase(m[1]!)).filter(Boolean);
}

/** Literal phrases go in as-is; a phrase that would be parsed as /regex/ is escaped into an equivalent regex. */
export function toBannedPattern(phrase: string): string {
  if (!REGEX_LIKE.test(phrase)) return phrase;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/\s+/g, "\\s+");
  return `/${escaped}/i`;
}

function quote(s: string, max = 160): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return `"${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
}

const STATUS_RANK: Record<ClaimVerification["status"], number> = { ungrounded: 0, needs_review: 1, verified: 2 };

interface PickedPhrase {
  phrase: string;
  source: "reviewer_quote" | "claim" | "note" | "sentence";
  claim?: ClaimVerification;
}

/**
 * The exact offending claim phrase for unverified_claim / factual_error:
 * 1. a phrase the reviewer explicitly quoted in the note (they pinpointed it — the narrowest correct ban);
 * 2. the hunk's non-verified claims, ungrounded before needs_review: the claim text itself when proposedText states it
 *    verbatim, else the new proposedText sentence that states it (LLM claims are often paraphrases);
 * 3. the new sentence best matching the reviewer/judge note;
 * 4. verified claims (factual_error: the verifier can verify the wrong subject, see evals/report.md §5);
 * 5. the first sentence the hunk adds.
 */
function pickBannedPhrase(input: ProposeRuleInput): PickedPhrase | null {
  const { hunk } = input;
  const fresh = newSentences(hunk);
  const notes = [input.note, input.judgeNote].filter((n): n is string => !!n && n.trim().length > 0);

  for (const n of notes) {
    const q = quotedPhrases(n).find((p) => bannable(hunk, p));
    if (q) return { phrase: q, source: "reviewer_quote" };
  }

  const fromClaims = (claims: ClaimVerification[]): PickedPhrase | null => {
    const ranked = claims
      .map((c) => ({ c, phrase: cleanPhrase(c.claim) }))
      .map((x) => ({ ...x, literal: bannable(hunk, x.phrase) }))
      .sort((a, b) => STATUS_RANK[a.c.status] - STATUS_RANK[b.c.status] || Number(b.literal) - Number(a.literal));
    for (const { c, phrase, literal } of ranked) {
      if (literal) return { phrase, source: "claim", claim: c };
      const s = bestSentence(fresh, c.claim);
      if (s && bannable(hunk, s)) return { phrase: s, source: "claim", claim: c };
    }
    return null;
  };

  const nonVerified = fromClaims(input.claims.filter((c) => c.status !== "verified"));
  if (nonVerified) return nonVerified;
  for (const n of notes) {
    const s = bestSentence(fresh, n, 0.2);
    if (s && bannable(hunk, s)) return { phrase: s, source: "note" };
  }
  const verified = fromClaims(input.claims.filter((c) => c.status === "verified"));
  if (verified) return verified;
  const first = fresh.find((s) => bannable(hunk, s));
  return first ? { phrase: first, source: "sentence" } : null;
}

/** A phrase the hunk adds that the reviewer quoted, else the first new sentence (for voice/intent rules). */
function offendingPhrase(input: ProposeRuleInput): string | null {
  const { hunk } = input;
  for (const n of [input.note, input.judgeNote]) {
    if (!n) continue;
    const q = quotedPhrases(n).find((p) => isSpecific(p) && phraseIn(hunk.proposedText, p));
    if (q) return q;
  }
  const fresh = newSentences(hunk).filter(isSpecific);
  const note = input.note ?? input.judgeNote;
  return (note ? bestSentence(fresh, note, 0.2) : null) ?? fresh[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* proposeRule                                                         */
/* ------------------------------------------------------------------ */

export interface ProposeRuleInput {
  reasonCode: RejectionReason;
  note?: string | null;
  page: { path: string; url: string; h1: string };
  hunk: RefreshHunk;
  /** Finalized claims of this hunk (hunkIndex is ignored). */
  claims: ClaimVerification[];
  /** The judge's note on this hunk, when it had one. */
  judgeNote?: string | null;
  /** Cannibalization conflicts for this hunk (refresh_hunks.cannibalization), or the run-level target-query conflicts. */
  cannibalization?: CannibalizationConflict[];
}

export interface ProposedRule {
  ruleType: "banned_claim" | "locked_section" | "voice_guideline" | "drafting_guideline" | "cannibalization_guideline";
  ruleText: string;
  rulePayload: ProposedRulePayload;
  /** Text a future draft for this case must not contain (regression expectation). */
  forbiddenSubstrings: string[];
}

export function proposeRule(input: ProposeRuleInput): ProposedRule {
  const { reasonCode, page, hunk } = input;
  const note = input.note?.trim() || null;
  const judgeNote = input.judgeNote?.trim() || null;
  const where = `${page.path}#${hunk.anchor}`;
  const section = hunk.sectionHeading.trim() ? `"${hunk.sectionHeading.trim()}"` : "the intro";
  const because = note ? ` Reviewer: ${quote(note)}.` : judgeNote ? ` Judge: ${quote(judgeNote)}.` : "";

  switch (reasonCode) {
    case "unverified_claim":
    case "factual_error": {
      const picked = pickBannedPhrase(input);
      if (picked) {
        const label = reasonCode === "factual_error" ? "factually wrong" : "unverified";
        const status = picked.claim ? ` (verifier status: ${picked.claim.status})` : "";
        return {
          ruleType: "banned_claim",
          ruleText: `Ban the ${label} claim ${quote(picked.phrase, 240)}${status}: rejected on ${where}.${because}`,
          rulePayload: { op: "add_banned_claim", pattern: toBannedPattern(picked.phrase) },
          forbiddenSubstrings: [picked.phrase],
        };
      }
      // Nothing new to ban (e.g. the hunk only removed a qualifier): keep the lesson as a page-scoped guideline.
      return {
        ruleType: "drafting_guideline",
        ruleText: `Drafting guideline for ${page.path}: rejected ${reasonCode} in ${section}.${because}`,
        rulePayload: {
          op: "add_voice_guideline",
          text:
            `On ${page.path}: do not ${reasonCode === "factual_error" ? "change or remove facts, dates or qualifiers" : "add claims"} ` +
            `without a supporting Brand Fact (a ${hunk.changeType} edit in ${section} was rejected as ${reasonCode}${note ? `: ${quote(note)}` : ""}).`,
        },
        forbiddenSubstrings: [],
      };
    }

    case "locked_cta_touched": {
      const reason = `locked_cta_touched: ${note ?? judgeNote ?? "reviewer rejected an edit to CTA/pricing/offer copy in this section"}`;
      return {
        ruleType: "locked_section",
        ruleText: `Lock section ${section} (#${hunk.anchor}) on ${page.path}: the agent must not edit it again.${because}`,
        rulePayload: { op: "add_locked_section", path: page.path, anchor: hunk.anchor, reason },
        forbiddenSubstrings: [],
      };
    }

    case "off_brand_voice": {
      const phrase = offendingPhrase(input);
      const text = phrase
        ? `Avoid phrasing like ${quote(phrase)} — rejected as off-brand voice on ${where}${note ? ` (reviewer: ${quote(note)})` : ""}.`
        : `Rejected as off-brand voice on ${where}: ${quote(note ?? judgeNote ?? hunk.proposedText)}.`;
      return {
        ruleType: "voice_guideline",
        ruleText: `Voice guideline: ${text}`,
        rulePayload: { op: "add_voice_guideline", text },
        forbiddenSubstrings: phrase ? [phrase] : [],
      };
    }

    case "wrong_intent": {
      const phrase = offendingPhrase(input);
      const text =
        `On ${page.path} ("${page.h1}"): keep edits on the page's existing search intent — a ${hunk.changeType} edit in ${section}` +
        `${phrase ? ` that added ${quote(phrase)}` : ""} was rejected as wrong intent${note ? ` (reviewer: ${quote(note)})` : ""}.`;
      return {
        ruleType: "drafting_guideline",
        ruleText: `Drafting guideline for ${page.path}: ${text}`,
        rulePayload: { op: "add_voice_guideline", text },
        forbiddenSubstrings: [],
      };
    }

    case "too_aggressive": {
      const from = hunk.originalText.length;
      const to = hunk.proposedText.length;
      const growth = from > 0 ? to / from : 0;
      const text =
        `On ${page.path}: keep ${hunk.changeType} edits surgical — the rejected edit in ${section} rewrote ${from} → ${to} chars` +
        ` (${growth.toFixed(1)}×); stay close to the original passage's length and wording${note ? ` (reviewer: ${quote(note)})` : ""}.`;
      return {
        ruleType: "drafting_guideline",
        ruleText: `Drafting guideline for ${page.path}: ${text}`,
        rulePayload: { op: "add_voice_guideline", text },
        forbiddenSubstrings: [],
      };
    }

    case "cannibalization_risk": {
      const conflicts = [...(input.cannibalization ?? [])].sort(
        (a, b) =>
          Number(b.severity === "block") - Number(a.severity === "block") ||
          b.similarity - a.similarity ||
          a.competingUrl.localeCompare(b.competingUrl),
      );
      const top = conflicts[0];
      if (top) {
        const text =
          `On ${page.path}: do not target ${quote(top.candidate)} — ${top.competingUrl} already covers it ` +
          `(${top.matchedField}: ${quote(top.matchedText)}). Link to that page instead of competing with it${note ? ` (reviewer: ${quote(note)})` : ""}.`;
        return {
          ruleType: "cannibalization_guideline",
          ruleText: `Cannibalization guideline: ${text}`,
          rulePayload: { op: "add_voice_guideline", text },
          forbiddenSubstrings: phraseIn(hunk.proposedText, top.candidate) && !phraseIn(hunk.originalText, top.candidate) ? [top.candidate] : [],
        };
      }
      const heading = newHeadingsIntroduced(hunk.originalText, hunk.proposedText)[0];
      const text = heading
        ? `On ${page.path}: do not add headings like ${quote(heading)} that overlap other pages on the site${note ? ` (reviewer: ${quote(note)})` : ""}.`
        : `On ${page.path}: avoid content in ${section} that competes with other pages on the site${note ? ` (reviewer: ${quote(note)})` : ""}.`;
      return {
        ruleType: "cannibalization_guideline",
        ruleText: `Cannibalization guideline: ${text}`,
        rulePayload: { op: "add_voice_guideline", text },
        forbiddenSubstrings: heading ? [heading] : [],
      };
    }
  }
}

/* ------------------------------------------------------------------ */
/* applyRuleToProfile                                                  */
/* ------------------------------------------------------------------ */

function sameEntry(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  if (REGEX_LIKE.test(a.trim()) || REGEX_LIKE.test(b.trim())) return false;
  return normalizeForMatch(a) === normalizeForMatch(b);
}

function addUnique(list: string[], value: string): void {
  if (!list.some((x) => sameEntry(x, value))) list.push(value);
}

/** Pure + idempotent: returns a new profile (input untouched); applying the same payload twice is a no-op. */
export function applyRuleToProfile(profile: BrandProfile, payload: ProposedRulePayload): BrandProfile {
  const rule = ProposedRulePayloadSchema.parse(payload);
  const next = structuredClone(profile);
  switch (rule.op) {
    case "add_banned_claim":
      addUnique(next.bannedClaims, rule.pattern.trim());
      break;
    case "add_locked_section":
      if (!next.lockedSections.some((s) => s.path === rule.path && s.anchor === rule.anchor)) {
        next.lockedSections.push({ path: rule.path, anchor: rule.anchor, reason: rule.reason });
      }
      break;
    case "add_locked_page":
      addUnique(next.lockedPages, rule.path);
      break;
    case "add_voice_guideline":
      addUnique(next.voice.guidelines, rule.text.trim());
      break;
    case "add_competitor_framing":
      addUnique(next.competitorFraming, rule.text.trim());
      break;
  }
  const checked = BrandProfileSchema.safeParse(next);
  if (!checked.success) throw new Error(`applyRuleToProfile produced an invalid BrandProfile: ${checked.error.message}`);
  return next;
}

/* ------------------------------------------------------------------ */
/* Accept / dismiss                                                    */
/* ------------------------------------------------------------------ */

/** Caller holds the workspace row lock and supplied the current active version. */
export async function writeProfileVersion(
  tx: DbExecutor, prev: typeof brandProfiles.$inferSelect, nextProfile: BrandProfile, changeNote: string,
  retiredFactIds = prev.retiredFactIds,
) {
  const [maxRow] = await tx
    .select({ max: sql<number>`coalesce(max(${brandProfiles.version}), 0)::int` })
    .from(brandProfiles)
    .where(eq(brandProfiles.workspaceId, prev.workspaceId));
  await tx
    .update(brandProfiles)
    .set({ active: false })
    .where(and(eq(brandProfiles.workspaceId, prev.workspaceId), eq(brandProfiles.active, true)));
  const [created] = await tx
    .insert(brandProfiles)
    .values({
      workspaceId: prev.workspaceId,
      version: (maxRow?.max ?? prev.version) + 1,
      active: true,
      profile: nextProfile,
      sourcePageUrls: prev.sourcePageUrls,
      extractionModel: prev.extractionModel,
      factsProfileId: factsProfileIdOf(prev),
      retiredFactIds,
      changeNote: changeNote.slice(0, 2000),
    })
    .returning({ id: brandProfiles.id, version: brandProfiles.version });
  if (!created) throw new Error("insert into brand_profiles returned no row");
  return created;
}

async function lockPendingRule(tx: DbExecutor, ruleId: string): Promise<ProposedRuleRow> {
  // Row lock: a concurrent accept/dismiss of the same rule waits here and then sees the decided status (→ 409).
  const [rule] = await tx.select().from(proposedRules).where(eq(proposedRules.id, ruleId)).for("update");
  if (!rule) throw new ReviewError(404, `proposed rule ${ruleId} not found`);
  if (rule.status !== "pending") throw new ReviewError(409, `proposed rule ${ruleId} is already ${rule.status}`);
  return rule;
}

/**
 * Applies a pending rule: one transaction creates brand_profiles version max+1 (active, facts inherited through
 * factsProfileId, changeNote naming the rule), deactivates the previous version, marks the rule accepted and emits
 * rule.decided. Profile versions are serialized per workspace with a row lock on the workspace. If the active profile
 * already contains the rule (another accepted rule added the same thing), no empty version is created: the rule is
 * accepted with appliedProfileId = the current version.
 */
export async function acceptRule(
  db: DbExecutor,
  ruleId: string,
): Promise<{ rule: ProposedRuleRow; profile: { id: string; version: number } }> {
  return db.transaction(async (tx) => {
    const rule = await lockPendingRule(tx, ruleId);
    const payload = ProposedRulePayloadSchema.safeParse(rule.rulePayload);
    if (!payload.success) {
      throw new ReviewError(422, `proposed rule ${ruleId} has no machine-applicable payload`, { issues: payload.error.issues });
    }
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, rule.workspaceId)).for("update");
    const [prev] = await tx
      .select()
      .from(brandProfiles)
      .where(and(eq(brandProfiles.workspaceId, rule.workspaceId), eq(brandProfiles.active, true)))
      .orderBy(desc(brandProfiles.version))
      .limit(1);
    if (!prev) throw new ReviewError(409, `workspace ${rule.workspaceId} has no active brand profile to apply the rule to`);

    const nextProfile = applyRuleToProfile(prev.profile, payload.data);
    let applied = { id: prev.id, version: prev.version };
    if (JSON.stringify(nextProfile) !== JSON.stringify(prev.profile)) {
      applied = await writeProfileVersion(tx, prev, nextProfile, `accepted proposed rule ${rule.id} (${rule.reasonCode}): ${rule.ruleText}`);
    }

    const [updated] = await tx
      .update(proposedRules)
      .set({ status: "accepted", appliedProfileId: applied.id, decidedAt: new Date() })
      .where(eq(proposedRules.id, rule.id))
      .returning();
    if (!updated) throw new Error(`update of proposed rule ${rule.id} returned no row`);
    await emitEvent(tx, { type: "rule.decided", workspaceId: rule.workspaceId, ruleId: rule.id, status: "accepted", brandProfileId: applied.id });
    return { rule: updated, profile: applied };
  });
}

/** Marks a pending rule dismissed (the regression eval case stays: the mistake still happened). */
export async function dismissRule(db: DbExecutor, ruleId: string): Promise<ProposedRuleRow> {
  return db.transaction(async (tx) => {
    const rule = await lockPendingRule(tx, ruleId);
    const [updated] = await tx
      .update(proposedRules)
      .set({ status: "dismissed", decidedAt: new Date() })
      .where(eq(proposedRules.id, rule.id))
      .returning();
    if (!updated) throw new Error(`update of proposed rule ${rule.id} returned no row`);
    await emitEvent(tx, { type: "rule.decided", workspaceId: rule.workspaceId, ruleId: rule.id, status: "dismissed", brandProfileId: null });
    return updated;
  });
}
