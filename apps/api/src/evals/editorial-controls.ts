/** Diagnostic pairs invented after the audit. These are probes of behavior, not a held-out quality sample. */
import { recheckClaimEvidence, type ClaimVerification, type RefreshHunk } from "@maintouch/shared";

type Pair = {
  name: string;
  original: string;
  proposed: string;
  expect: "pass" | "review";
  records?: [string, string][];
};

const album = "A human reviews album descriptions before they appear in the catalog.";
const exportFeature = "The recording studio exports separate instrument tracks.";
const price = "Studio starts at $30 per month.";
const fee = "The pottery class has no setup fee.";

const examples: Pair[] = [
  { name: "Review · descriptions", original: "Submit your album details.", proposed: album, expect: "pass",
    records: [[album, album]] },
  { name: "Review · also audio uploads", original: "Submit your album details.",
    proposed: "Upload your audio and album descriptions. A human reviews everything before it goes live.", expect: "review",
    records: [["A human reviews everything before it goes live.", album]] },
  { name: "Bundle · included", original: "Choose a recording package.",
    proposed: "Export individual tracks with Studio, starting at $30 per month.", expect: "pass",
    records: [[exportFeature, "Studio exports separate instrument tracks."], [price, price]] },
  { name: "Bundle · different package", original: "Choose a recording package.",
    proposed: "Export individual tracks with Studio, starting at $30 per month.", expect: "review",
    records: [[exportFeature, "Separate instrument tracks are available exclusively with Orchestra."], [price, price]] },
  { name: "Quantifier · same meaning", original: "Most reservations arrive online.",
    proposed: "Most reservations come in online.", expect: "pass" },
  { name: "Quantifier · new majority", original: "Some reservations arrive online.",
    proposed: "Most reservations come in online.", expect: "review" },
  { name: "Condition · complete quote", original: "Register for pottery.", proposed: fee, expect: "pass",
    records: [[fee, "Sign up for pottery. No setup fee."]] },
  { name: "Condition · short quote", original: "Register for pottery.", proposed: fee, expect: "review",
    records: [[fee, "Sign up for pottery."]] },
  { name: "Date · preserved", original: "In 2022, 38% of visits came by train.",
    proposed: "In 2022, trains accounted for 38% of visits.", expect: "pass" },
  { name: "Date · stripped", original: "In 2022, 38% of visits came by train.",
    proposed: "Trains accounted for 38% of visits.", expect: "review" },
];

export function controls() {
  return examples.map(example => {
    const source = "https://example.org/catalog";
    const hunk: RefreshHunk = {
      sectionHeading: "Details", anchor: "details", originalText: example.original, proposedText: example.proposed,
      changeType: "tighten_structure", riskLevel: "low", rationale: "Paired example", citedUrls: [source], evidenceSignals: [],
    };
    // Mock extraction and start each supplied claim as verified, so only rechecking can raise a warning.
    const claims: ClaimVerification[] = (example.records ?? []).map(([claim, evidenceSnippet]) => ({
      claim, evidenceSnippet, sourceUrl: source, hunkIndex: 0, status: "verified", claimType: "other",
      reasoning: "Synthetic input", evidenceVerbatim: true, factId: null, origin: "llm", downgradedFrom: null,
    }));
    const output = recheckClaimEvidence(hunk, 0, claims, "https://example.org/");
    const observed = output.some(c => c.status !== "verified") ? "review" : "pass";
    return { ...example, observed, matches: observed === example.expect };
  });
}
