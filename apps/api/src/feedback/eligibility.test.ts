import { describe, expect, it } from "vitest";
import type { ClaimVerification } from "@maintouch/shared";
import type { HunkVerdict } from "./context.js";
import { hunkEligibility, NO_JUDGE_VERDICT_REASON } from "./eligibility.js";

function claim(status: ClaimVerification["status"], text = "c"): ClaimVerification {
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
    origin: "llm",
  };
}

const verdict = (v: HunkVerdict["verdict"], reasonCode: HunkVerdict["reasonCode"] = null, note = ""): HunkVerdict => ({
  hunkIndex: 0,
  verdict: v,
  reasonCode,
  note,
});

describe("hunkEligibility (pure gate core)", () => {
  it("is eligible only with passing invariants, no unresolved claim and an acceptance", () => {
    expect(hunkEligibility({ invariantFailures: [], claims: [claim("verified")], verdict: verdict("accept") })).toEqual({
      eligible: true,
      reasons: [],
    });
    expect(hunkEligibility({ invariantFailures: [], claims: [claim("needs_review")], verdict: verdict("accept") }).eligible).toBe(false);
    expect(hunkEligibility({ invariantFailures: [], claims: [], verdict: verdict("revise", "too_aggressive") }).eligible).toBe(false);
  });

  it("a missing judge verdict is not clean (positive evidence required)", () => {
    for (const v of [undefined, null]) {
      expect(hunkEligibility({ invariantFailures: [], claims: [], verdict: v })).toEqual({ eligible: false, reasons: [NO_JUDGE_VERDICT_REASON] });
    }
  });

  it("lists every failed condition in a stable order: invariants, claims, judge", () => {
    const r = hunkEligibility({
      invariantFailures: ["banned_claims", "internal_links_preserved"],
      claims: [claim("ungrounded", "3x more citations"), claim("verified"), claim("ungrounded", "in 30 days")],
      verdict: verdict("reject", "factual_error", "wrong number"),
    });
    expect(r).toEqual({
      eligible: false,
      reasons: [
        "invariants failed: banned_claims, internal_links_preserved",
        '2 ungrounded claim(s): "3x more citations"; "in 30 days"',
        'judge verdict "reject" (factual_error): wrong number',
      ],
    });
  });
});
