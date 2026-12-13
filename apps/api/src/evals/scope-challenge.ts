/**
 * Separate, synthetic challenge set. Every row pairs a narrow case with a wider claim.
 * Variants are correlated. Never combine them with the 43 historical edit ratings.
 */
import { recheckClaimEvidence, type ClaimVerification, type RefreshHunk } from "@maintouch/shared";

type Claim = [string, string];
type Case = { before?: string; proposed: string; claims?: Claim[] };
type Pair = { area: "Oversight" | "Plan" | "Quantifier" | "Date"; name: string; pass: Case; review: Case };

function checked(proposed: string, snippet: string): Case {
  return { proposed, claims: [[proposed, snippet]] };
}

function priced(proposed: string, feature: string, amount: string, belongs: string, elsewhere: string) {
  const variant = (quote: string): Case => ({ proposed, claims: [[feature, quote], [amount, amount]] });
  return { pass: variant(belongs), review: variant(elsewhere) };
}

const pairs: Pair[] = [
  {
    area: "Oversight", name: "listing text versus photography",
    pass: checked("A human reviews the listing text.", "A human reviews the listing text."),
    review: checked("A human reviews everything before release.", "A human reviews the listing text."),
  },
  {
    area: "Oversight", name: "update with a passive construction",
    pass: checked("All changes are reviewed by a human.", "All changes are reviewed by a human."),
    review: checked("All changes are reviewed by a human.", "Billing corrections are reviewed by a human."),
  },
  {
    area: "Oversight", name: "an explicit editor",
    pass: checked("An editor checks every program note.", "An editor checks every program note."),
    review: checked("An editor checks every upload.", "An editor checks every program note."),
  },
  {
    area: "Oversight", name: "person as approver",
    pass: checked("A person approves listing captions.", "A person approves listing captions."),
    review: checked("A person approves every submission.", "A person approves listing captions."),
  },
  {
    area: "Oversight", name: "a verifier missed the assurance entirely",
    pass: { proposed: "Ask who reviews an entry before sharing it." },
    review: { proposed: "A human reviews everything before release." },
  },
  {
    area: "Plan", name: "annual billing",
    ...priced("Download vector tiles with Terrain, starting at $65 per year.", "You can download vector tiles.",
      "Terrain starts at $65 per year.", "Terrain includes vector tile downloads.", "Summit includes vector tile downloads."),
  },
  {
    area: "Plan", name: "monthly fee with a comma",
    ...priced("Book private cabins with Voyager, starting at $1,200 per month.", "Members can book private cabins.",
      "Voyager starts at $1,200 per month.", "Voyager members can book private cabins.", "Club members can book private cabins."),
  },
  {
    area: "Plan", name: "lowercase package",
    ...priced("Get itemized invoices with amber, starting at €18 per month.", "Members get itemized invoices.",
      "amber starts at €18 per month.", "amber members get itemized invoices.", "onyx members get itemized invoices."),
  },
  {
    area: "Plan", name: "price in front",
    ...priced("For £34 per month, Meadow includes private lessons.", "Students can attend private lessons.",
      "Meadow costs £34 per month.", "Meadow includes private lessons.", "Oak includes private lessons."),
  },
  {
    area: "Plan", name: "separate restrictions in one row",
    ...priced("Buy parking passes with Indigo, starting at $25 per month.", "Residents can buy parking passes.",
      "Indigo starts at $25 per month.", "Indigo includes parking passes.", "Indigo covers trains, whereas Violet includes parking passes."),
  },
  {
    area: "Quantifier", name: "cohort shrinks or expands",
    pass: { before: "Most local entries arrive by courier.", proposed: "Most local entries come in by courier." },
    review: { before: "Most local entries arrive by courier.", proposed: "Most entries come in by courier." },
  },
  {
    area: "Quantifier", name: "frequency versus instruction",
    pass: { proposed: "Always check the invoice date." },
    review: { proposed: "Invoices always arrive on time." },
  },
  {
    area: "Quantifier", name: "extra statement alongside a repeated one",
    pass: { before: "Most volunteers register online.", proposed: "Most volunteers sign up online." },
    review: { before: "Most volunteers register online.", proposed: "Most volunteers register online, and most donors renew." },
  },
  {
    area: "Quantifier", name: "predicate changed",
    pass: { before: "Most orders arrive via rail.", proposed: "Most orders come in via rail." },
    review: { before: "Most orders arrive via rail.", proposed: "Most orders come in via boat." },
  },
  {
    area: "Quantifier", name: "advice beside an existing assertion",
    pass: { before: "Most courses run weekly.", proposed: "Most courses run weekly. Verify the timetable." },
    review: { before: "Some courses run weekly.", proposed: "Most courses run weekly. Verify the timetable." },
  },
  {
    area: "Date", name: "percent to word",
    pass: { before: "In 2023, 42% chose rail.", proposed: "In 2023, 42 percent chose rail." },
    review: { before: "In 2023, 42% chose rail.", proposed: "42 percent chose rail." },
  },
  {
    area: "Date", name: "decimal percentage",
    pass: { before: "In 2021, 0.7% chose tea.", proposed: "Tea accounted for 0.7% in 2021." },
    review: { before: "In 2021, 0.7% chose tea.", proposed: "Tea accounted for 0.7%." },
  },
  {
    area: "Date", name: "unrelated year elsewhere",
    pass: { before: "In 2020, 18% rode bikes.", proposed: "The 2020 report found 18% rode bikes. A bus route opened in 2023." },
    review: { before: "In 2020, 18% rode bikes.", proposed: "18% rode bikes. A bus route opened in 2023." },
  },
  {
    area: "Date", name: "an absolute survey count",
    pass: { before: "Our 2022 survey counted 806 responses.", proposed: "In 2022 our survey drew 806 responses." },
    review: { before: "Our 2022 survey counted 806 responses.", proposed: "Our survey drew 806 responses." },
  },
  {
    area: "Date", name: "an old result attributed to a later year",
    pass: { before: "In 2021, 29% selected paper.", proposed: "Paper received 29% in 2021." },
    review: { before: "In 2021, 29% selected paper.", proposed: "Paper received 29% in 2025." },
  },
];

const formats: Record<string, (text: string) => string> = {
  plain: value => value,
  emphasis: value => "**" + value + "**",
  spacing: value => value.replaceAll(" ", "\u00a0"),
  bullet: value => "- " + value,
};

export function challenge() {
  const sourceUrl = "https://example.org/reference";
  return pairs.flatMap(pair => (["pass", "review"] as const).flatMap(expected => {
    const example = pair[expected];
    const claims: ClaimVerification[] = (example.claims ?? []).map(([text, evidenceSnippet]) => ({
      hunkIndex: 0, claim: text, claimType: "other", status: "verified", factId: null, sourceUrl,
      evidenceSnippet, reasoning: "Synthetic provisional record", evidenceVerbatim: true, downgradedFrom: null, origin: "llm",
    }));
    return Object.entries(formats).map(([format, transform]) => {
      const edit: RefreshHunk = {
        originalText: transform(example.before ?? "Read more."), proposedText: transform(example.proposed),
        sectionHeading: "Details", anchor: "details", changeType: "tighten_structure",
        riskLevel: "low", rationale: "Synthetic", evidenceSignals: [], citedUrls: [sourceUrl],
      };
      const result = recheckClaimEvidence(edit, 0, claims, "https://example.org/");
      const observed = result.some(c => c.status !== "verified") ? "review" : "pass";
      return { area: pair.area, name: pair.name, format, expected, observed, matches: observed === expected, ...example };
    });
  }));
}
