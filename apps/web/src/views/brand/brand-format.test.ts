import { csvCell } from "./offer-review";
import { describe, expect, it } from "vitest";
import {
  clusterEvidence,
  clusterSourceLabel,
  decisionMeaning,
  decisionProse,
  dedupeExamples,
  describeRulePayload,
  excludedSummary,
  factCategoryLabel,
  highlightSegments,
  linkLabel,
  lockReasonProse,
  matchedFieldLabel,
  offerNextStep,
  ownerLabel,
  parseChangeNote,
  reasonLabel,
  ruleDirective,
  ruleTypeLabel,
  stripHeadingMarks,
  versionDelta,
} from "./brand-format";

describe("rule payload prose", () => {
  it("describes a literal banned phrase as enforced by the invariant", () => {
    const p = describeRulePayload({ op: "add_banned_claim", pattern: "free tier for a full year" });
    expect(p.summary).toBe("Bans this phrase in every future draft.");
    expect(p.quoted).toBe("free tier for a full year");
    expect(p.quotedIsPattern).toBe(false);
    expect(p.enforced).toBe(true);
    expect(p.applicable).toBe(true);
  });

  it("flags regex banned claims so they render as patterns", () => {
    const p = describeRulePayload({ op: "add_banned_claim", pattern: "/guarantee[sd]? rankings/i" });
    expect(p.quotedIsPattern).toBe(true);
    expect(p.summary).toContain("regular expression");
  });

  it("describes locked sections and pages with their location", () => {
    const s = describeRulePayload({ op: "add_locked_section", path: "/pricing", anchor: "plans", reason: "locked_cta_touched: CTA" });
    expect(s.summary).toBe("Locks section #plans on /pricing, so the agent can't edit it again.");
    expect(s.quoted).toBe("locked_cta_touched: CTA");
    expect(s.enforced).toBe(true);
    const pg = describeRulePayload({ op: "add_locked_page", path: "/demo" });
    expect(pg.summary).toBe("Locks the page /demo, so no refresh run can edit it.");
    expect(pg.quoted).toBeNull();
  });

  it("marks guidelines as guidance only", () => {
    const v = describeRulePayload({ op: "add_voice_guideline", text: "Avoid hype." });
    expect(v.enforced).toBe(false);
    expect(v.quoted).toBe("Avoid hype.");
    expect(v.enforcement).toMatch(/^Guidance only/);
    expect(describeRulePayload({ op: "add_voice_guideline", text: "Stay surgical." }, "drafting_guideline").summary).toMatch(/^Adds a drafting guideline/);
    expect(describeRulePayload({ op: "add_voice_guideline", text: "x" }, "cannibalization_guideline").summary).toMatch(/^Adds a cannibalization/);
    expect(describeRulePayload({ op: "add_voice_guideline", text: "x" }, "voice_guideline").summary).toBe("Adds a writing guideline to the brand voice.");
    expect(describeRulePayload({ op: "add_competitor_framing", text: "Stay factual." }).summary).toBe(
      "Adds a rule for how competitors are framed.",
    );
  });

  it("treats missing, unknown or incomplete payloads as not applicable", () => {
    for (const bad of [null, undefined, "x", {}, { op: "nope" }, { op: "add_banned_claim" }, { op: "add_locked_section", path: "/a" }]) {
      const p = describeRulePayload(bad);
      expect(p.applicable).toBe(false);
      expect(p.enforced).toBe(false);
    }
  });

  it("labels reasons and rule types, humanizing unknown ones", () => {
    expect(reasonLabel("locked_cta_touched")).toBe("Locked CTA touched");
    expect(reasonLabel("brand_new_reason")).toBe("Brand new reason");
    expect(reasonLabel(null)).toBe("Unknown reason");
    expect(ruleTypeLabel("cannibalization_guideline")).toBe("Cannibalization guideline");
    expect(ruleTypeLabel("other_kind")).toBe("Other kind");
  });
});

describe("rule directives", () => {
  it("says the rule as the instruction the agent follows, with the words it is about", () => {
    expect(ruleDirective({ op: "add_banned_claim", pattern: "free for a full year" })).toEqual({
      text: "Never make this claim",
      quote: "free for a full year",
      pattern: false,
    });
    expect(ruleDirective({ op: "add_banned_claim", pattern: "/guarantee[sd]? rankings/i" })).toMatchObject({ pattern: true, quote: "/guarantee[sd]? rankings/i" });
    expect(ruleDirective({ op: "add_voice_guideline", text: "Avoid hype." }).text).toBe("Follow this voice guideline");
    expect(ruleDirective({ op: "add_voice_guideline", text: "x" }, "drafting_guideline").text).toBe("Follow this drafting guideline");
    expect(ruleDirective({ op: "add_competitor_framing", text: "Stay factual." }).quote).toBe("Stay factual.");
  });

  it("names a locked section by its heading when known, else its anchor", () => {
    const payload = { op: "add_locked_section", path: "/pricing", anchor: "plans", reason: "x" };
    expect(ruleDirective(payload, "locked_section", "Plans and pricing").text).toBe("Never edit “Plans and pricing” on /pricing again");
    expect(ruleDirective(payload).text).toBe("Never edit section #plans on /pricing again");
    expect(ruleDirective({ op: "add_locked_page", path: "/demo" }).text).toBe("Never edit /demo again");
  });

  it("degrades to a plain statement for payloads it can't apply", () => {
    for (const bad of [null, {}, { op: "nope" }, { op: "add_banned_claim" }]) {
      expect(ruleDirective(bad)).toEqual({ text: "This rule has no change the agent can apply", quote: null, pattern: false });
    }
  });
});

describe("offer finding helpers", () => {
  it("names the owner and what the decision means", () => {
    expect(ownerLabel("pricing_owner")).toBe("The pricing owner");
    expect(ownerLabel("legal_team")).toBe("Legal team");
    expect(ownerLabel(null)).toBe("No owner recorded");
    expect(decisionMeaning("keep_offer_copy_locked")).toMatch(/^Offer copy stays locked in refresh runs/);
    expect(decisionMeaning("new_policy")).toBe("New policy.");
  });

  it("states the one site-level fix with the count and the pricing page", () => {
    const s = offerNextStep(40, "blog posts", "/pricing");
    expect(s).toContain("each offer on the 40 blog posts");
    expect(s).toContain("eligibility with /pricing");
  });

  it("states the decision and owner", () => {
    expect(decisionProse("keep_offer_copy_locked", "pricing_owner")).toBe("Offer copy stays locked; routed to the pricing owner");
    expect(decisionProse("new_policy", null)).toBe("New policy");
    expect(decisionProse(null, "legal_team")).toBe("Routed to legal team");
    expect(decisionProse(null, null)).toBe("No decision recorded");
  });

  it("dedupes example sentences across classes and merges their values", () => {
    const s = "The free tier tracks 35 prompts for one full year.";
    const out = dedupeExamples([
      { examples: [{ url: "u1", sentence: s, value: "free tier" }] },
      { examples: [{ url: "u1", sentence: s, value: "1 year" }, { url: "u2", sentence: "Other.", value: "1 year" }] },
      { examples: [{ url: "u1", sentence: s, value: "35 prompts" }, { url: "u1", sentence: s, value: "free tier" }] },
    ]);
    expect(out).toEqual([
      { url: "u1", sentence: s, values: ["free tier", "1 year", "35 prompts"] },
      { url: "u2", sentence: "Other.", values: ["1 year"] },
    ]);
  });

  it("highlights literal values case-insensitively, longest first", () => {
    expect(highlightSegments("The Free tier tracks 35 prompts.", ["free tier", "35 prompts", "1 year"])).toEqual([
      { text: "The ", mark: false },
      { text: "Free tier", mark: true },
      { text: " tracks ", mark: false },
      { text: "35 prompts", mark: true },
      { text: ".", mark: false },
    ]);
    expect(highlightSegments("a free tier", ["free", "free tier"])).toEqual([
      { text: "a ", mark: false },
      { text: "free tier", mark: true },
    ]);
    expect(highlightSegments("no values (here)", [])).toEqual([{ text: "no values (here)", mark: false }]);
    expect(highlightSegments("price $149 (starting)", ["$149 (starting)"])).toEqual([
      { text: "price ", mark: false },
      { text: "$149 (starting)", mark: true },
    ]);
  });

  it("summarizes excluded sentences, largest first, dropping zeros", () => {
    expect(excludedSummary({ thirdParty: 58, generic: 1, question: 0, negated: 17 })).toBe(
      "58 about competitors, 17 negated lines, 1 generic remark",
    );
    expect(excludedSummary(null)).toBe("");
  });
});

describe("cluster helpers", () => {
  it("labels sources and grades evidence strength", () => {
    expect(clusterSourceLabel("run_target_query")).toBe("Run conflict");
    expect(clusterSourceLabel("page_title_overlap")).toBe("Title overlap");
    expect(clusterEvidence(["page_title_overlap", "run_target_query"]).strength).toBe("run");
    expect(clusterEvidence(["page_title_overlap"]).strength).toBe("title");
    expect(matchedFieldLabel("slug")).toBe("URL slug");
    expect(matchedFieldLabel("meta_description")).toBe("meta description");
  });
});

describe("lock reasons", () => {
  it("turns API reason codes into prose", () => {
    expect(lockReasonProse("auto_locked_path")).toBe("Core path, always locked");
    expect(lockReasonProse("brand_profile")).toBe("Listed in the brand profile");
    expect(lockReasonProse("page_flag:auto-locked: pricing page (pricing tables & plan claims)")).toBe(
      "Flagged at crawl: pricing page (pricing tables & plan claims)",
    );
    expect(lockReasonProse("page_flag")).toBe("Flagged at crawl");
    expect(lockReasonProse("page_flag:")).toBe("Flagged at crawl");
    expect(lockReasonProse("manual_lock")).toBe("Manual lock");
  });
});

describe("brand versions", () => {
  it("diffs counts between versions", () => {
    const v1 = { bannedClaims: 23, voiceGuidelines: 10, lockedSections: 96 };
    expect(versionDelta(v1, { bannedClaims: 24, voiceGuidelines: 10, lockedSections: 96 })).toEqual(["+1 banned claim"]);
    expect(versionDelta(v1, { bannedClaims: 23, voiceGuidelines: 8, lockedSections: 97 })).toEqual([
      "−2 voice guidelines",
      "+1 locked section",
    ]);
    expect(versionDelta(null, v1)).toEqual([]);
  });

  it("parses the change note written by rule acceptance", () => {
    const id = "0b9e6a52-3c1f-4c8e-9d1a-2f4b5c6d7e8f";
    expect(parseChangeNote(`accepted proposed rule ${id} (unverified_claim): Ban the unverified claim "x".`)).toEqual({
      ruleId: id,
      reasonCode: "unverified_claim",
      text: 'Ban the unverified claim "x".',
    });
    expect(parseChangeNote("manual edit")).toBeNull();
    expect(parseChangeNote(null)).toBeNull();
  });
});

describe("facts", () => {
  it("labels categories", () => {
    expect(factCategoryLabel("product_capability")).toBe("Product capability");
    expect(factCategoryLabel("new_kind")).toBe("New kind");
  });
});

describe("links and excerpts", () => {
  it("labels the home page by host and other pages by path", () => {
    expect(linkLabel("https://maintouch.com/")).toBe("maintouch.com");
    expect(linkLabel("https://maintouch.com/pricing?x=1")).toBe("/pricing");
    expect(linkLabel("not a url")).toBe("not a url");
  });

  it("drops leading Markdown heading marks only", () => {
    expect(stripHeadingMarks("# Where marketers build pipeline.")).toBe("Where marketers build pipeline.");
    expect(stripHeadingMarks("### Title")).toBe("Title");
    expect(stripHeadingMarks("Use #1 sparingly")).toBe("Use #1 sparingly");
  });
});

it("quotes review exports and treats spreadsheet expressions in notes and excerpts as text", () => {
  expect(csvCell('quoted "name", here')).toBe('"quoted ""name"", here"');
  for (const cell of ["=1", " +2", "@row", "-3", "\t  =1"]) {
    expect(csvCell(cell)).toBe(`"'${cell}"`);
  }
});
