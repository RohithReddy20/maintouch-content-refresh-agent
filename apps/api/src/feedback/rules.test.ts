import { describe, expect, it } from "vitest";
import {
  BrandProfileSchema,
  checkInvariants,
  compileBannedClaim,
  type CannibalizationConflict,
  type ClaimVerification,
  type RefreshHunk,
} from "@maintouch/shared";
import { fixtureProfile, fixtureSite, memoryContext } from "../refresh/test-fixtures.js";
import { invariantContextFor } from "../refresh/context.js";
import { applyRuleToProfile, deterministicCheckFor, proposeRule, toBannedPattern, type ProposeRuleInput } from "./rules.js";

const page = { path: "/blogs/answer-engine-optimization-guide", url: "https://acme.test/blogs/answer-engine-optimization-guide", h1: "AEO guide" };
const ORIGINAL = "The core techniques are clear definitions and direct answers.";
const STAT = "Teams that refresh pages see 3x more AI citations within 30 days";

function hunk(patch: Partial<RefreshHunk> = {}): RefreshHunk {
  return {
    sectionHeading: "What is answer engine optimization?",
    anchor: "what-is-answer-engine-optimization",
    changeType: "add_aeo_answer",
    originalText: ORIGINAL,
    proposedText: `${ORIGINAL} ${STAT}. Most teams **also** see faster indexing.`,
    rationale: "r",
    evidenceSignals: [],
    citedUrls: [],
    riskLevel: "medium",
    ...patch,
  };
}

function claim(text: string, status: ClaimVerification["status"], origin: ClaimVerification["origin"] = "llm"): ClaimVerification {
  return {
    hunkIndex: 0,
    claim: text,
    claimType: "numeric",
    status,
    factId: null,
    sourceUrl: null,
    evidenceSnippet: null,
    reasoning: "",
    evidenceVerbatim: false,
    downgradedFrom: null,
    origin,
  };
}

const input = (patch: Partial<ProposeRuleInput>): ProposeRuleInput => ({
  reasonCode: "unverified_claim",
  page,
  hunk: hunk(),
  claims: [],
  ...patch,
});

describe("proposeRule: unverified_claim / factual_error → banned claim", () => {
  it("bans the exact ungrounded claim phrase when proposedText states it verbatim (ungrounded beats needs_review)", () => {
    const r = proposeRule(
      input({ claims: [claim("Most teams also see faster indexing", "needs_review"), claim(STAT, "ungrounded")], note: "made-up stat" }),
    );
    expect(r.rulePayload).toEqual({ op: "add_banned_claim", pattern: STAT });
    expect(r.ruleType).toBe("banned_claim");
    expect(r.ruleText).toContain(`"${STAT}"`);
    expect(r.ruleText).toContain("verifier status: ungrounded");
    expect(r.ruleText).toContain('Reviewer: "made-up stat"');
    expect(r.forbiddenSubstrings).toEqual([STAT]);
    expect(deterministicCheckFor(r.rulePayload)).toBe("banned_claims");
  });

  it("maps a paraphrased LLM claim to the proposedText sentence that states it", () => {
    const r = proposeRule(input({ claims: [claim("Refreshing pages triples AI citations in a month", "ungrounded")] }));
    expect(r.rulePayload).toEqual({ op: "add_banned_claim", pattern: STAT });
  });

  it("a phrase the reviewer explicitly quotes wins (narrower, reviewer-pinpointed ban)", () => {
    const r = proposeRule(input({ claims: [claim(STAT, "ungrounded")], note: 'the "3x more AI citations" number is invented' }));
    expect(r.rulePayload).toEqual({ op: "add_banned_claim", pattern: "3x more AI citations" });
  });

  it("falls back to the reviewer note when every claim is verified (factual_error)", () => {
    const r = proposeRule(
      input({ reasonCode: "factual_error", claims: [claim(STAT, "verified")], note: "faster indexing is not something we promise" }),
    );
    expect(r.rulePayload).toEqual({ op: "add_banned_claim", pattern: "Most teams also see faster indexing" });
    expect(r.ruleText).toContain("factually wrong");
  });

  it("a qualifier-stripping edit bans exactly the misleading rewrite, not the original sentence", () => {
    const removal = hunk({ originalText: "Backlinko's 2024 study found 46% of searches are local.", proposedText: "Backlinko's study found 46% of searches are local." });
    const r = proposeRule(input({ reasonCode: "factual_error", hunk: removal, claims: [], note: "dropped the year" }));
    expect(r.rulePayload).toEqual({ op: "add_banned_claim", pattern: "Backlinko's study found 46% of searches are local" });
    const m = compileBannedClaim("Backlinko's study found 46% of searches are local")!;
    expect(m.match(removal.originalText)).toBeNull();
  });

  it("never bans text that was already in originalText: a pure deletion falls back to a page guideline", () => {
    const deletion = hunk({ originalText: "Acme is fast to set up. Acme ranks every page in a week.", proposedText: "Acme is fast to set up." });
    const r = proposeRule(input({ reasonCode: "factual_error", hunk: deletion, claims: [claim("Acme is fast to set up", "needs_review")], note: "the removed line was true" }));
    expect(r.rulePayload.op).toBe("add_voice_guideline");
    expect(r.ruleType).toBe("drafting_guideline");
    expect(r.ruleText).toContain("the removed line was true");
    expect(deterministicCheckFor(r.rulePayload)).toBeNull();
  });

  it("is deterministic and the banned pattern makes invariant 5 fail on a repeat of the hunk", () => {
    const ctx = memoryContext();
    const h = hunk({
      anchor: "what-is-answer-engine-optimization",
      originalText: "The core techniques are clear definitions, direct answers near the top of a section, and well-labelled lists.",
      proposedText: `The core techniques are clear definitions, direct answers near the top of a section, and well-labelled lists. ${STAT}.`,
    });
    const a = proposeRule(input({ hunk: h, claims: [claim(STAT, "ungrounded")] }));
    const b = proposeRule(input({ hunk: h, claims: [claim(STAT, "ungrounded")] }));
    expect(a).toEqual(b);
    const before = checkInvariants(invariantContextFor(ctx, [h]));
    expect(before.checks.find((c) => c.id === "banned_claims")!.passed).toBe(true);
    const profile = applyRuleToProfile(ctx.profile.profile, a.rulePayload);
    const after = checkInvariants({ ...invariantContextFor(ctx, [h]), bannedClaims: profile.bannedClaims });
    expect(after.checks.find((c) => c.id === "banned_claims")).toMatchObject({ passed: false, offendingHunks: [0] });
  });

  it("escapes a phrase that would otherwise be parsed as a /regex/", () => {
    const phrase = "/pricing is free for everyone/";
    const pattern = toBannedPattern(phrase);
    expect(pattern).not.toBe(phrase);
    const m = compileBannedClaim(pattern)!;
    expect(m.match(`Note: ${phrase} today`)).not.toBeNull();
    expect(m.match("pricing is free for everyone")).toBeNull();
    expect(toBannedPattern("plain phrase here")).toBe("plain phrase here");
  });
});

describe("proposeRule: other reason codes", () => {
  it("locked_cta_touched → lock the hunk's section anchor on that page", () => {
    const r = proposeRule(input({ reasonCode: "locked_cta_touched", hunk: hunk({ anchor: "get-started", sectionHeading: "Get started" }), note: "do not touch the CTA" }));
    expect(r.rulePayload).toEqual({ op: "add_locked_section", path: page.path, anchor: "get-started", reason: "locked_cta_touched: do not touch the CTA" });
    expect(r.ruleType).toBe("locked_section");
    expect(deterministicCheckFor(r.rulePayload)).toBe("locked_content_untouched");
  });

  it("off_brand_voice → voice guideline quoting the reviewer-quoted offending phrase", () => {
    const h = hunk({ proposedText: `${ORIGINAL} Supercharge your rankings with our revolutionary AI magic.` });
    const r = proposeRule(input({ reasonCode: "off_brand_voice", hunk: h, note: 'we never say "revolutionary AI magic"' }));
    expect(r.rulePayload).toEqual({
      op: "add_voice_guideline",
      text: `Avoid phrasing like "revolutionary AI magic" — rejected as off-brand voice on ${page.path}#what-is-answer-engine-optimization (reviewer: "we never say "revolutionary AI magic"").`,
    });
    expect(r.forbiddenSubstrings).toEqual(["revolutionary AI magic"]);
    expect(deterministicCheckFor(r.rulePayload)).toBeNull();
  });

  it("off_brand_voice without a quote quotes the sentence the hunk added", () => {
    const h = hunk({ proposedText: `${ORIGINAL} Supercharge your rankings with our revolutionary AI magic.` });
    const r = proposeRule(input({ reasonCode: "off_brand_voice", hunk: h }));
    expect(r.rulePayload.op).toBe("add_voice_guideline");
    expect(r.forbiddenSubstrings).toEqual(["Supercharge your rankings with our revolutionary AI magic"]);
  });

  it("wrong_intent and too_aggressive → page-scoped drafting guidelines", () => {
    const wi = proposeRule(input({ reasonCode: "wrong_intent", note: "this is an explainer, not a product page" }));
    expect(wi.ruleType).toBe("drafting_guideline");
    expect(wi.rulePayload.op).toBe("add_voice_guideline");
    expect(wi.rulePayload.op === "add_voice_guideline" && wi.rulePayload.text).toMatch(/^On \/blogs\/answer-engine-optimization-guide \("AEO guide"\): keep edits on the page's existing search intent/);

    const ta = proposeRule(input({ reasonCode: "too_aggressive" }));
    expect(ta.rulePayload.op === "add_voice_guideline" && ta.rulePayload.text).toContain(`rewrote ${ORIGINAL.length} → ${hunk().proposedText.length} chars`);
  });

  it("cannibalization_risk → guideline naming the competing URL and query (block before warn)", () => {
    const conflicts: CannibalizationConflict[] = [
      { candidate: "AEO tools", competingUrl: "https://acme.test/blogs/tools", matchedField: "title", matchedText: "AEO tools compared", similarity: 0.5, tokenOverlap: 0.5, severity: "warn" },
      { candidate: "AEO checklist", competingUrl: "https://acme.test/blogs/aeo-checklist", matchedField: "h1", matchedText: "Answer Engine Optimization Checklist", similarity: 0.8, tokenOverlap: 0.7, severity: "block" },
    ];
    const r = proposeRule(input({ reasonCode: "cannibalization_risk", cannibalization: conflicts }));
    expect(r.ruleType).toBe("cannibalization_guideline");
    expect(r.rulePayload.op === "add_voice_guideline" && r.rulePayload.text).toBe(
      `On ${page.path}: do not target "AEO checklist" — https://acme.test/blogs/aeo-checklist already covers it (h1: "Answer Engine Optimization Checklist"). Link to that page instead of competing with it.`,
    );
  });

  it("cannibalization_risk without conflict data names the heading the hunk introduced", () => {
    const h = hunk({ proposedText: `${ORIGINAL}\n\n### Best AEO tools in 2026\n\nA list.` });
    const r = proposeRule(input({ reasonCode: "cannibalization_risk", hunk: h }));
    expect(r.rulePayload.op === "add_voice_guideline" && r.rulePayload.text).toContain('"Best AEO tools in 2026"');
    expect(r.forbiddenSubstrings).toEqual(["Best AEO tools in 2026"]);
  });
});

describe("applyRuleToProfile", () => {
  const profile = fixtureProfile(fixtureSite());

  it("is pure, idempotent and schema-valid for every op", () => {
    const snapshot = structuredClone(profile);
    const ops = [
      { op: "add_banned_claim", pattern: STAT },
      { op: "add_locked_section", path: page.path, anchor: "intro", reason: "cta" },
      { op: "add_locked_page", path: "/free" },
      { op: "add_voice_guideline", text: "Never say magic." },
      { op: "add_competitor_framing", text: "Compare on execution, not dashboards." },
    ] as const;
    let p = profile;
    for (const op of ops) {
      const once = applyRuleToProfile(p, op);
      expect(applyRuleToProfile(once, op)).toEqual(once);
      expect(BrandProfileSchema.safeParse(once).success).toBe(true);
      p = once;
    }
    expect(profile).toEqual(snapshot);
    expect(p.bannedClaims).toEqual([...profile.bannedClaims, STAT]);
    expect(p.lockedSections).toEqual([{ path: page.path, anchor: "intro", reason: "cta" }]);
    expect(p.lockedPages).toEqual(["/free"]);
    expect(p.voice.guidelines.at(-1)).toBe("Never say magic.");
    expect(p.competitorFraming.at(-1)).toBe("Compare on execution, not dashboards.");
  });

  it("treats literal banned phrases case/whitespace-insensitively but regexes exactly", () => {
    const a = applyRuleToProfile(profile, { op: "add_banned_claim", pattern: "  Guaranteed   #1 RANKING " });
    expect(a.bannedClaims).toEqual(profile.bannedClaims);
    const b = applyRuleToProfile(profile, { op: "add_banned_claim", pattern: "/guaranteed #1 ranking/i" });
    expect(b.bannedClaims).toHaveLength(profile.bannedClaims.length + 1);
  });

  it("rejects a malformed payload", () => {
    expect(() => applyRuleToProfile(profile, { op: "add_banned_claim", pattern: "" })).toThrow();
  });
});
