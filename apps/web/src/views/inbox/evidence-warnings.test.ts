import { describe, expect, it } from "vitest";
import type { DraftInputs } from "@maintouch/shared";
import { explanationWarning, missingRestriction } from "./evidence-warnings";

const absent: DraftInputs = { facts: 4, searchSource: null, comparison: "none", prompts: 0, strikingQueries: 0, answerSamples: 0 };
const search: DraftInputs = { ...absent, searchSource: "live_oauth", comparison: "available" };
const answers: DraftInputs = { ...absent, prompts: 2, answerSamples: 8 };

describe("unsupported references in an assessment", () => {
  it("compares both categories independently and requires actual records", () => {
    const claim = "I reviewed the Search Console metrics and answer-engine results for the schedule.";
    expect(explanationWarning(claim, absent)).toContain("Neither was supplied");
    expect(explanationWarning(claim, search)).toContain("No answer samples");
    expect(explanationWarning(claim, answers)).toContain("search data. None");
    expect(explanationWarning(claim, { ...search, prompts: 3, answerSamples: 6 })).toBeNull();
    expect(explanationWarning(claim, null)).toBeNull();
    expect(explanationWarning(null, absent)).toBeNull();
    expect(explanationWarning("GSC data showed consistent demand.", absent)).toContain("search data");
    expect(explanationWarning("No traffic figures were available, but I reviewed AEO probes.", absent)).toContain("No answer samples");
  });

  it("ignores titles, negated measurements, plans, unrelated language and incomplete evidence", () => {
    for (const reason of [
      "I checked the release notes. No search data or AI answers were provided.",
      "I couldn’t review AI answers. The timetable does not mention them.",
      "I reviewed the article “Search Console metrics” against the handbook.",
      "Check Search Console next month to see whether interest changes.",
      "I used the site search to find the reference manual.",
      "The guide shows how to configure Search Console.",
      "I checked whether AI answers were available.",
    ]) expect(explanationWarning(reason, absent), reason).toBeNull();
    expect(explanationWarning("Reviewed search performance.", { ...search, comparison: "incomplete" })).toBeNull();
    expect(explanationWarning("Analyzed search metrics.", { ...search, searchSource: "fixture_replay" })).toBeNull();
  });
});

describe("explicit restriction at the end of a quote", () => {
  const claim = {
    status: "verified" as const, sourceUrl: "https://training.invalid/rules", evidenceVerbatim: true,
    evidenceSnippet: "Training credits last 60 days and cannot be transferred.",
  };
  const sentence = "Training credits last 60 days.";
  it("flags a copied statement that stops before the attached limit", () => {
    for (const tail of ["cannot be transferred", "can’t be shared", "must not be resold", "may not be pooled", "can only be used once"]) {
      const source = { ...claim, evidenceSnippet: "Training credits last 60 days, but " + tail + "." };
      expect(missingRestriction(source, sentence, "Read the schedule. " + sentence)).toBe(tail);
    }
  });

  it("skips missing sources and matches, uncertain evidence and other sentences", () => {
    for (const patch of [
      { status: "needs_review" as const }, { evidenceVerbatim: false }, { sourceUrl: null },
      { sourceFailure: { at: null, status: 404 } }, { evidenceSnippet: "Training credits last 60 days and cover supplies." },
      { evidenceSnippet: "Training credits last 60 days. Course passes cannot be transferred." },
    ]) expect(missingRestriction({ ...claim, ...patch }, sentence, sentence)).toBeNull();
    expect(missingRestriction(claim, undefined, sentence)).toBeNull();
    expect(missingRestriction(claim, "Course passes last 60 days.", sentence)).toBeNull();
  });

  it("suppresses the warning when the restriction may be carried elsewhere", () => {
    for (const text of [
      claim.evidenceSnippet, sentence + " You can’t transfer them.", "Nontransferable. " + sentence,
      "No transfers allowed. " + sentence, sentence + " Transfers are prohibited.",
    ]) expect(missingRestriction(claim, sentence, text)).toBeNull();
  });
});
