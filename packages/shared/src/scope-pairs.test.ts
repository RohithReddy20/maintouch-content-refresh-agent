import { describe, expect, it } from "vitest";
import { recheckClaimEvidence } from "./claims.js";
import type { ClaimVerification, RefreshHunk } from "./schemas.js";

const sourceUrl = "https://example.org/terms";
const claim = (text: string, quote = text): ClaimVerification => ({
  hunkIndex: 0, claim: text, claimType: "other", status: "verified", factId: null, sourceUrl,
  evidenceSnippet: quote, evidenceVerbatim: true, origin: "llm", reasoning: "Provisional", downgradedFrom: null,
});

function check(proposedText: string, records: ClaimVerification[], originalText = "Read the guide.") {
  const edit: RefreshHunk = {
    originalText, proposedText, sectionHeading: "Help", anchor: "help", changeType: "tighten_structure",
    riskLevel: "low", rationale: "Improve clarity", evidenceSignals: [], citedUrls: [sourceUrl],
  };
  const evaluated = recheckClaimEvidence(edit, 0, records, "https://example.org/start");
  expect(recheckClaimEvidence(edit, 0, evaluated, "https://example.org/start")).toEqual(evaluated);
  return evaluated.filter(c => c.status !== "verified");
}

describe("human sign-off follows the action it covers", () => {
  const review = "A human reviews everything before publication.";
  const descriptions = "A human reviews exhibit descriptions before publication.";
  it.each([
    ["Upload photos and exhibit descriptions. " + review, review, descriptions],
    ["Schedule events and send invitations with human approval for all changes.", "Human approval for all changes.", "Event notices require human approval."],
    ["We synchronize audio and send notifications. A human reviews anything before release.", "A human reviews anything before release.", "We write the transcript and a human reviews it before release."],
    ["Our teams update maps and translations. A human review happens before anything goes live.", "A human review happens before anything goes live.", "We translate labels and run a human review before anything goes live."],
  ])("requests evidence for a wider assurance in %s", (text, statement, quote) => {
    expect(check(text, [claim(statement, quote)])).toMatchObject([{ status: "needs_review", evidenceVerbatim: true, downgradedFrom: "verified" }]);
  });

  it("catches a new uncovered assurance without a verifier record", () => {
    expect(check("Set up your listing. " + review, [])).toMatchObject([{ claim: review, origin: "deterministic" }]);
  });

  it("keeps bounded, directly quoted and explicitly universal review workflows", () => {
    expect(check(descriptions, [claim(descriptions)])).toEqual([]);
    expect(check("Submit your listing. " + review, [claim(review)])).toEqual([]);
    expect(check("A human reviews photos and captions.", [claim("A human reviews photos and captions.")])).toEqual([]);
    expect(check("Does a human review everything?", [])).toEqual([]);
    expect(check("Check with a human reviewer before changing a ticket.", [])).toEqual([]);
  });
});

describe("compound statements linking capabilities to a price", () => {
  const price = claim("Navigator starts at $24 per month.");
  const feature = "The service exports offline maps.";
  const proposed = "Export offline maps with Navigator, starting at $24 per month.";

  it("requests a joint source even when the price and feature passed separately", () => {
    const bad = check(proposed, [price, claim(feature, "The Atlas subscription includes offline maps.")]);
    expect(bad).toMatchObject([{ claim: proposed, origin: "deterministic", status: "needs_review" }]);
    expect(bad[0]?.reasoning).toContain("Navigator");
  });

  it("respects an explicit association and independent sentences", () => {
    expect(check(proposed, [price, claim(feature, "Navigator exports offline maps.")])).toEqual([]);
    expect(check(feature + " " + price.claim, [price, claim(feature, "Atlas exports offline maps.")])).toEqual([]);
    const trial = "Navigator starts at $24 per month and includes a trial.";
    expect(check(trial, [price, claim("Navigator includes a trial.")])).toEqual([]);
  });

  it("does not confuse a plan substring or another feature with a match", () => {
    expect(check(proposed, [price, claim(feature, "NavigatorPlus exports offline maps.")])).toHaveLength(1);
    expect(check(proposed, [price, claim(feature, "Navigator shows bus stops. Atlas exports offline maps.")])).toHaveLength(1);
  });

  it("preserves the issue when the feature precedes the priced package", () => {
    const sentence = "The service sends route updates to your phone, with Wayfinder starting at €12 per month.";
    expect(check(sentence, [claim("Wayfinder starts at €12 per month."), claim("The service sends route updates to your phone.")]))
      .toMatchObject([{ claim: sentence, status: "needs_review" }]);
  });
});

describe("majority claims in a rewrite", () => {
  it("avoids double checking an equivalent majority statement", () => {
    expect(check("Most orders come in by email.", [], "Most orders arrive by email.")).toEqual([]);
    expect(check("Most parents register online.", [], "Most parents sign up online.")).toEqual([]);
  });
  it.each([
    ["Some orders arrive by email.", "Most orders come in by email."],
    ["Most school orders arrive by email.", "Most orders come in by email."],
    ["Most orders arrive by email.", "Most orders come in by post."],
    ["Most orders arrive by email.", "Most orders never come in by email."],
    ["Most returns take one day.", "Most returns take one hour."],
    ["Most members register online.", "Most visitors register online."],
    ["Most members sign up online.", "Most members register online and qualify for a refund."],
  ])("retains the warning when the subject, action or qualifier changes: %s", (before, after) => {
    expect(check(after, [], before)).toMatchObject([{ status: "needs_review" }]);
  });
  it("does not upgrade prior warnings", () => {
    const text = "Most orders come in by email.";
    const warning = { ...claim(text), status: "needs_review" as const };
    expect(check(text, [warning], "Most orders arrive by email.")).toEqual([warning]);
  });
});

describe("context boundaries across clauses and dates", () => {
  it.each([
    ["In 2019, our survey had 2,100 responses.", "The survey collected 2,100 responses."],
    ["In 2019, our survey had 2,100 responses.", "A 2020 survey received 2100 responses."],
    ["In 2022, we surveyed 18,530 users.", "We surveyed 18,530 users."],
    ["28% were active in 2019.", "In 2022, 28 percent were active."],
    ["Most teams train on Mondays.", "Most teams train on Mondays, and most compete on Fridays."],
    ["Most trees lose leaves.", "Most trees lose leaves and most trees need annual trimming."],
  ])("flags a changed observation in %s", (before, after) => {
    expect(check(after, [], before)).toHaveLength(1);
  });

  it.each([
    ["In 2023, our survey had 812 responses.", "The 2023 survey received 812 responses."],
    ["In 2021 we spoke to 21 members.", "Check the calendar after 21 days."],
    ["In 2021 we polled 420 users.", "Read the full report."],
    ["In 2021, we had 400 subscribers.", "The conference room has 400 seats."],
    ["Most programs start in May.", "Most programs start in May, and registration opens earlier."],
  ])("leaves safe context changes alone: %s", (before, after) => {
    expect(check(after, [], before)).toEqual([]);
  });

  it("keeps the new year when the supplied verification directly supports it", () => {
    const statement = "Our 2025 study found 31% of trips were local.";
    expect(check(statement, [claim(statement)], "Our 2022 study found 31% of trips were local.")).toEqual([]);
  });

  it("does not use another plan in the same source sentence to endorse a bundle", () => {
    const copy = "Get route summaries with metro, starting at €21 per year.";
    const price = claim("metro starts at €21 per year.");
    const feature = "Subscribers receive route summaries.";
    expect(check(copy, [price, claim(feature, "metro subscribers receive route summaries.")])).toEqual([]);
    expect(check(copy, [price, claim(feature, "metro includes live departures, but express subscribers receive route summaries.")]))
      .toHaveLength(1);
  });

  it("treats a human reviewer label as a scope claim only when it promises coverage", () => {
    const detail = "A moderator checks every submission.";
    expect(check(detail, [claim(detail)])).toEqual([]);
    expect(check(detail, [claim(detail, "A moderator checks flagged messages.")])).toHaveLength(1);
    expect(check("Ask whether a moderator checks every submission?", [])).toEqual([]);
    expect(check("Review safety rules with a staff member.", [])).toEqual([]);
  });
});
