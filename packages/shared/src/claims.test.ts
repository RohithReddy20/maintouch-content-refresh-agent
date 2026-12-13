import { describe, expect, it } from "vitest";
import type { LlmClaimJudgement, RefreshHunk, StoredBrandFact } from "./schemas.js";
import {
  blocksAutoApproval,
  claimTokenKey,
  extractNewClaimTokens,
  finalizeClaims,
  recheckClaimEvidence,
  summarizeClaims,
  type ClaimToken,
  type EvidenceCorpus,
} from "./claims.js";

function hunk(originalText: string, proposedText: string, anchor = "__intro"): RefreshHunk {
  return {
    sectionHeading: "",
    anchor,
    changeType: "update_stats",
    originalText,
    proposedText,
    rationale: "refresh",
    evidenceSignals: [],
    citedUrls: [],
    riskLevel: "medium",
  };
}

const tokensOf = (out: ClaimToken[]) => out.map((t) => [t.hunkIndex, t.kind, t.token]);

describe("extractNewClaimTokens", () => {
  it("finds new percents, years and product names, but not tokens already in originalText", () => {
    const out = extractNewClaimTokens([
      hunk(
        "In 2026, AI answer engines sit at the top of that funnel too.",
        "In 2026, AI answer engines like ChatGPT and Google AI Overviews now drive 12% of B2B research sessions, up from 4.5% in 2024.",
      ),
    ]);
    expect(tokensOf(out)).toEqual([
      [0, "proper_noun", "ChatGPT"],
      [0, "proper_noun", "Google AI Overviews"],
      [0, "percent", "12%"],
      [0, "percent", "4.5%"],
      [0, "year", "2024"],
    ]);
  });

  it("handles multipliers, k/M suffixes, thousands separators, fractions, quarters and currency", () => {
    const out = extractNewClaimTokens([
      hunk(
        "One customer grew from 1200 sessions.",
        "Teams that refresh quarterly see 3x more AI citations and 10k extra visits; one customer grew from 1,200 to 4,800 sessions in Q3 2026 at $4.2M ARR, with 24/7 monitoring and a 1.5 million impression lift.",
      ),
    ]);
    expect(tokensOf(out)).toEqual([
      [0, "number", "3x"],
      [0, "number", "10k"],
      [0, "number", "4,800"],
      [0, "date", "Q3 2026"],
      [0, "currency", "$4.2M"],
      [0, "number", "24/7"],
      [0, "number", "1.5 million"],
    ]);
  });

  it("does not report a year that already appears in the original (even inside a date), but does report new dates", () => {
    const out = extractNewClaimTokens([
      hunk("Updated for 2026.", "Updated January 2026: in 2026 the median B2B blog lost 18 percent of clicks (as of March 5, 2026)."),
      hunk("Published January 2026.", "Published January 2026; refreshed for 2026."),
    ]);
    expect(tokensOf(out)).toEqual([
      [0, "date", "January 2026"],
      [0, "percent", "18 percent"],
      [0, "date", "March 5, 2026"],
    ]);
  });

  it("treats 40 percent ≡ 40% and 1,200 ≡ 1200 as the same token", () => {
    const out = extractNewClaimTokens([hunk("Clicks fell 40 percent to 1200.", "Clicks fell 40% to 1,200 last year.")]);
    expect(out).toEqual([]);
    expect(claimTokenKey("percent", "40 percent")).toBe(claimTokenKey("percent", "40%"));
    expect(claimTokenKey("currency", "$1.5 million")).toBe(claimTokenKey("currency", "$1.5M"));
    expect(claimTokenKey("date", "January 5th, 2026")).toBe(claimTokenKey("date", "Jan 5 2026"));
  });

  it("ignores numbers in URLs, code, list numbering, footnotes and alphanumerics like GA4/H2/B2B", () => {
    const out = extractNewClaimTokens([
      hunk(
        "Steps:",
        "1. Open the [GA4 report](https://maintouch.com/blogs/top-10-ga4-reports-2025)\n2. Run `SELECT 42`\n3. Check H2 tags for B2B pages [^3]",
      ),
    ]);
    expect(out).toEqual([]);
  });

  it("skips known entities, generic title words, sentence-initial words and heading lines for proper nouns", () => {
    const out = extractNewClaimTokens(
      [
        hunk(
          "Maintouch helps.",
          "## Funnel Stages Explained\n\nMaintouch helps. The Search Console report and Maintouch AI show it. Integrates with Salesforce, HubSpot and Semrush Enterprise. **Key Takeaways:** Refresh often.",
        ),
      ],
      ["Maintouch"],
    );
    expect(tokensOf(out)).toEqual([
      [0, "proper_noun", "Search Console"],
      [0, "proper_noun", "Salesforce"],
      [0, "proper_noun", "HubSpot"],
      [0, "proper_noun", "Semrush Enterprise"],
    ]);
  });

  it("treats sentence-initial capitals carefully", () => {
    const out = extractNewClaimTokens([
      hunk("Intro.", "Track Salesforce leads weekly. Google Search Console shows queries. Acme agrees. Semrush data helps."),
    ]);
    expect(tokensOf(out)).toEqual([
      [0, "proper_noun", "Salesforce"],
      [0, "proper_noun", "Google Search Console"],
    ]);
  });

  it("finds new numbers in tables and years in new headings", () => {
    const out = extractNewClaimTokens([
      hunk(
        "## Funnel stages\n\n| Stage | Share |\n| --- | --- |\n| TOFU | 60% |",
        "## Funnel stages in 2025\n\n| Stage | Share |\n| --- | --- |\n| TOFU | 60% |\n| MOFU | 25% |",
      ),
    ]);
    expect(tokensOf(out)).toEqual([
      [0, "year", "2025"],
      [0, "percent", "25%"],
    ]);
  });

  it("returns nothing when proposed adds no claim-bearing tokens", () => {
    expect(extractNewClaimTokens([hunk("Most teams review these numbers monthly.", "Most teams review these numbers every month.")])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */

const INTEGRATIONS_URL = "https://maintouch.com/integrations";
const ACME_URL = "https://maintouch.com/customers/acme";
const BLOG_URL = "https://maintouch.com/blogs/what-is-an-seo-funnel";

function fact(partial: Partial<StoredBrandFact> & Pick<StoredBrandFact, "id" | "statement" | "evidenceSnippet" | "sourceUrl">): StoredBrandFact {
  return { category: "product_capability", confidence: 0.9, verifiedVerbatim: true, ...partial };
}

const CORPUS: EvidenceCorpus = {
  facts: [
    fact({
      id: "f-hubspot",
      category: "integration",
      statement: "Maintouch integrates with HubSpot and Google Search Console.",
      sourceUrl: INTEGRATIONS_URL,
      evidenceSnippet: "Connect HubSpot and Google Search Console in two clicks",
    }),
    fact({
      id: "f-acme",
      category: "metric",
      statement: "Acme saw a 38% lift in organic clicks after refreshing 40 posts.",
      sourceUrl: ACME_URL,
      evidenceSnippet: "a 38% lift in organic clicks",
    }),
    fact({
      id: "f-unverified",
      category: "customer",
      statement: "Maintouch is used by Fortune 500 companies.",
      sourceUrl: "https://maintouch.com/about",
      evidenceSnippet: "trusted by Fortune 500 brands",
      verifiedVerbatim: false,
    }),
  ],
  pageTextByUrl: {
    [INTEGRATIONS_URL]: "## Integrations\n\nConnect **HubSpot** and [Google Search Console](https://search.google.com) in two clicks. Exports to Looker Studio weekly.",
    [ACME_URL]: "# Acme case study\n\nAcme saw a 38% lift in organic clicks after refreshing 40 posts with Maintouch. Time to publish dropped to 2 days.",
    [BLOG_URL]: "# What is an SEO funnel?\n\nIn 2026, AI answer engines sit at the top of the funnel.",
  },
};

function judgement(partial: Partial<LlmClaimJudgement> & Pick<LlmClaimJudgement, "claim">): LlmClaimJudgement {
  return {
    hunkIndex: 0,
    claimType: "integration",
    status: "verified",
    factId: null,
    sourceUrl: null,
    evidenceSnippet: null,
    reasoning: "LLM reasoning",
    ...partial,
  };
}

const HUNKS: RefreshHunk[] = [
  hunk(
    "Maintouch connects to your stack.",
    "Maintouch connects to HubSpot and Google Search Console, and Acme saw a 38% lift in organic clicks.",
  ),
  hunk("Most teams review these numbers monthly.", "Most teams review these numbers monthly; 12% of sessions now come from AI engines."),
];

describe("finalizeClaims — LLM verdicts", () => {
  it("accepts substantive verbatim Chinese evidence without requiring spaces, while rejecting invented evidence", () => {
    const sourceUrl = "https://coffee.example/about";
    const sentence = "咖啡豆均在本店进行烘焙。";
    const hunks = [hunk("我们的咖啡。", `我们的咖啡。${sentence}`)];
    const corpus = { facts: [], pageTextByUrl: { [sourceUrl]: sentence } };
    const make = (evidenceSnippet: string) => judgement({ claim: sentence, claimType: "capability", sourceUrl, evidenceSnippet });
    expect(finalizeClaims([make(sentence)], hunks, corpus, [])[0]).toMatchObject({ status: "verified", evidenceVerbatim: true });
    expect(finalizeClaims([make("咖啡豆全部通过了有机认证。")], hunks, corpus, [])[0])
      .toMatchObject({ status: "needs_review", evidenceVerbatim: false });
  });

  it("keeps 'verified' when a real factId resolves, taking source + snippet from the fact", () => {
    const [c] = finalizeClaims(
      [judgement({ claim: "Maintouch integrates with HubSpot", factId: "f-hubspot", sourceUrl: "https://hallucinated.example", evidenceSnippet: "made up" })],
      HUNKS,
      CORPUS,
      [],
    );
    expect(c).toMatchObject({
      status: "verified",
      factId: "f-hubspot",
      sourceUrl: INTEGRATIONS_URL,
      evidenceSnippet: "Connect HubSpot and Google Search Console in two clicks",
      evidenceVerbatim: true,
      downgradedFrom: null,
      origin: "llm",
      reasoning: "LLM reasoning",
    });
  });

  it("keeps 'verified' when the snippet is verbatim in the crawled page (URL form and markdown-insensitive)", () => {
    const [c] = finalizeClaims(
      [
        judgement({
          claim: "Maintouch exports to Looker Studio",
          sourceUrl: "https://www.maintouch.com/integrations/",
          evidenceSnippet: "Connect HubSpot and Google Search Console in two clicks. Exports to Looker Studio weekly.",
        }),
      ],
      HUNKS,
      CORPUS,
      [],
    );
    expect(c).toMatchObject({ status: "verified", evidenceVerbatim: true, downgradedFrom: null, factId: null });
  });

  it("downgrades 'verified' with a hallucinated factId and no evidence", () => {
    const [c] = finalizeClaims([judgement({ claim: "Maintouch integrates with Salesforce", factId: "f-999" })], HUNKS, CORPUS, []);
    expect(c).toMatchObject({ status: "needs_review", downgradedFrom: "verified", evidenceVerbatim: false, factId: null });
    expect(c!.reasoning).toContain('factId "f-999" does not exist');
    expect(c!.reasoning).toContain("Verifier said: LLM reasoning");
  });

  it("downgrades 'verified' when the snippet is paraphrased, too short, or the source is not crawled", () => {
    const out = finalizeClaims(
      [
        judgement({ claim: "Integrates with HubSpot", sourceUrl: INTEGRATIONS_URL, evidenceSnippet: "Maintouch syncs natively with HubSpot CRM" }),
        judgement({ claim: "Integrates with HubSpot", sourceUrl: INTEGRATIONS_URL, evidenceSnippet: "HubSpot" }),
        judgement({ claim: "AI engines cite 12% of pages", sourceUrl: "https://ahrefs.com/blog/ai-overviews", evidenceSnippet: "12% of pages are cited" }),
        judgement({ claim: "Integrates with HubSpot", sourceUrl: INTEGRATIONS_URL, evidenceSnippet: null }),
      ],
      HUNKS,
      CORPUS,
      [],
    );
    expect(out.map((c) => [c.status, c.downgradedFrom, c.evidenceVerbatim])).toEqual([
      ["needs_review", "verified", false],
      ["needs_review", "verified", false],
      ["needs_review", "verified", false],
      ["needs_review", "verified", false],
    ]);
    expect(out[0]!.reasoning).toContain("not found verbatim");
    expect(out[1]!.reasoning).toContain("too short");
    expect(out[2]!.reasoning).toContain("not a crawled page");
    expect(out[3]!.reasoning).toContain("no evidence snippet");
  });

  it("downgrades a verbatim-backed claim whose number differs from the evidence (hallucinated statistic)", () => {
    const [c] = finalizeClaims(
      [judgement({ claim: "Acme saw a 52% lift in organic clicks", claimType: "numeric", factId: "f-acme" })],
      HUNKS,
      CORPUS,
      [],
    );
    expect(c).toMatchObject({ status: "needs_review", downgradedFrom: "verified", evidenceVerbatim: true, factId: "f-acme" });
    expect(c!.reasoning).toContain('evidence does not contain "52%"');
  });

  it("requires the quoted source itself to support numbers in a generated fact statement", () => {
    const [c] = finalizeClaims(
      [judgement({ claim: "Acme refreshed 40 posts and saw a 38 percent lift", claimType: "numeric", factId: "f-acme" })],
      HUNKS,
      CORPUS,
      [],
    );
    expect(c).toMatchObject({ status: "needs_review", downgradedFrom: "verified" });
    expect(c!.reasoning).toContain('evidence does not contain "40"');
  });

  it("checks a stored quote against a newer crawl when drafting and at approval", () => {
    const j = judgement({ claim: "Maintouch integrates with HubSpot", factId: "f-hubspot" });
    const changed = "Connect other services instead.";
    const older = finalizeClaims([j], HUNKS, CORPUS, []);
    expect(older[0]?.status).toBe("verified");
    const latest = { ...CORPUS, pageTextByUrl: { [INTEGRATIONS_URL]: changed } };
    const atDraft = finalizeClaims([j], HUNKS, latest, []);
    const atReview = recheckClaimEvidence(HUNKS[0]!, 0, older, BLOG_URL, new Map([[INTEGRATIONS_URL, changed]]));
    for (const result of [atDraft, atReview]) {
      expect(result[0]).toMatchObject({ status: "needs_review", evidenceVerbatim: false, downgradedFrom: "verified" });
    }
    expect(older[0]?.status).toBe("verified");
  });

  it("downgrades facts that are not verbatim-verified against their source", () => {
    const [c] = finalizeClaims([judgement({ claim: "Used by Fortune 500 companies", claimType: "customer", factId: "f-unverified" })], HUNKS, CORPUS, []);
    expect(c).toMatchObject({ status: "needs_review", downgradedFrom: "verified", evidenceVerbatim: false, factId: "f-unverified" });
    expect(c!.reasoning).toContain("not verbatim-verified");
  });

  it("drops claims with an invalid hunkIndex and never upgrades needs_review/ungrounded", () => {
    const out = finalizeClaims(
      [
        judgement({ claim: "Out of range", hunkIndex: 7 }),
        judgement({ claim: "Integrates with HubSpot", status: "ungrounded", factId: "f-hubspot" }),
        judgement({ claim: "Integrates with HubSpot", status: "needs_review", factId: "f-hubspot" }),
      ],
      HUNKS,
      CORPUS,
      [],
    );
    expect(out.map((c) => [c.claim, c.status, c.evidenceVerbatim, c.downgradedFrom])).toEqual([
      ["Integrates with HubSpot", "ungrounded", true, null],
      ["Integrates with HubSpot", "needs_review", true, null],
    ]);
  });
});

describe("finalizeClaims — token grounding is scoped to facts, the page itself and the hunk's cited pages", () => {
  const h = [hunk("We track AI answers.", "We track AI answers. 87% of B2B buyers now start vendor research inside ChatGPT.")];
  const unrelated = "https://maintouch.com/blogs/unrelated-survey";
  it("marks a statistic ungrounded even when the number appears on some unrelated crawled page (negative-control regression)", () => {
    const corpus = { facts: [], pageTextByUrl: { [unrelated]: "In our survey, 87% of respondents liked dashboards." }, selfUrl: "https://maintouch.com/blogs/self" };
    const out = finalizeClaims([], h, corpus, extractNewClaimTokens(h));
    expect(out).toHaveLength(1);
    expect(out[0]!.status).toBe("ungrounded");
  });
  it("downgrades to needs_review when the number is on a page the hunk cites", () => {
    const cited = [{ ...h[0]!, citedUrls: [unrelated] }];
    const corpus = { facts: [], pageTextByUrl: { [unrelated]: "In our survey, 87% of respondents liked dashboards." } };
    const out = finalizeClaims([], cited, corpus, extractNewClaimTokens(cited));
    expect(out[0]!.status).toBe("needs_review");
    expect(out[0]!.reasoning).toContain(unrelated);
  });
  it("downgrades to needs_review when the number is already on the page under refresh", () => {
    const self = "https://maintouch.com/blogs/self";
    const corpus = { facts: [], pageTextByUrl: { [self]: "Elsewhere on this page: 87% of B2B buyers start in ChatGPT." }, selfUrl: self };
    expect(finalizeClaims([], h, corpus, extractNewClaimTokens(h))[0]!.status).toBe("needs_review");
  });
});

describe("finalizeClaims — deterministic claims for tokens the verifier missed", () => {
  it("adds an ungrounded claim for a statistic found nowhere in the evidence corpus", () => {
    const tokens = extractNewClaimTokens(HUNKS);
    expect(tokensOf(tokens)).toEqual([
      [0, "proper_noun", "HubSpot"],
      [0, "proper_noun", "Google Search Console"],
      [0, "proper_noun", "Acme"],
      [0, "percent", "38%"],
      [1, "percent", "12%"],
    ]);
    const out = finalizeClaims(
      [judgement({ claim: "Acme saw a 38% lift in organic clicks", claimType: "numeric", factId: "f-acme" })],
      HUNKS,
      CORPUS,
      tokens,
    );
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({
      hunkIndex: 1,
      claim: "Most teams review these numbers monthly; 12% of sessions now come from AI engines.",
      claimType: "numeric",
      status: "ungrounded",
      origin: "deterministic",
      factId: null,
      sourceUrl: null,
      evidenceSnippet: null,
      evidenceVerbatim: false,
      downgradedFrom: null,
    });
    expect(out[1]!.reasoning).toContain('"12%" (percent) appears in no Brand Fact, not on this page and not on any page the hunk cites');
    expect(summarizeClaims(out)).toEqual({ verified: 1, needs_review: 0, ungrounded: 1 });
    expect(blocksAutoApproval(out)).toBe(true);
  });

  it("uses needs_review when the uncovered number does exist in the corpus, and for years/dates", () => {
    const hunks = [
      hunk("Acme grew.", "Acme grew organic clicks by 38% after a refresh in 2025."),
    ];
    const out = finalizeClaims([], hunks, CORPUS, extractNewClaimTokens(hunks));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: "needs_review", origin: "deterministic", claimType: "numeric" });
    expect(out[0]!.reasoning).toContain('"38%" (percent) appears in Brand Fact f-acme');
    expect(out[0]!.reasoning).toContain('"2025" (year) needs human confirmation');
    expect(blocksAutoApproval(out)).toBe(true);

    const dateOnly = [hunk("Updated recently.", "Updated in March 2026.")];
    const d = finalizeClaims([], dateOnly, CORPUS, extractNewClaimTokens(dateOnly));
    expect(d).toEqual([expect.objectContaining({ status: "needs_review", claimType: "date", claim: "Updated in March 2026." })]);
  });

  it("does not duplicate tokens covered by a verifier claim of the same hunk (normalized: 1,200 ≡ 1200)", () => {
    const hunks = [hunk("Acme grew.", "Acme grew to 1,200 weekly sessions, up 12%.")];
    const tokens = extractNewClaimTokens(hunks);
    const out = finalizeClaims(
      [judgement({ claim: "Acme grew to 1200 weekly sessions, up 12 percent", status: "needs_review", claimType: "numeric" })],
      hunks,
      CORPUS,
      tokens,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.origin).toBe("llm");
  });

  it("a claim on a different hunk does not cover the token", () => {
    const hunks = [hunk("A.", "Clicks rose 12%."), hunk("B.", "Sessions rose 12%.")];
    const out = finalizeClaims(
      [judgement({ claim: "Clicks rose 12%", hunkIndex: 0, status: "needs_review", claimType: "numeric" })],
      hunks,
      CORPUS,
      extractNewClaimTokens(hunks),
    );
    expect(out.map((c) => [c.hunkIndex, c.origin, c.status])).toEqual([
      [0, "llm", "needs_review"],
      [1, "deterministic", "ungrounded"],
    ]);
  });

  it("groups tokens from one sentence into a single claim and ignores proper nouns / bad hunk indices", () => {
    const hunks = [hunk("Results vary.", "Teams see 3x more citations and 27% more clicks within 90 days. Semrush Enterprise agrees.")];
    const tokens: ClaimToken[] = [...extractNewClaimTokens(hunks), { hunkIndex: 4, token: "99%", kind: "percent" }];
    const out = finalizeClaims([], hunks, CORPUS, tokens);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      claim: "Teams see 3x more citations and 27% more clicks within 90 days.",
      status: "ungrounded",
    });
    expect(out[0]!.reasoning).toContain('"3x"');
    expect(out[0]!.reasoning).toContain('"27%"');
    expect(out[0]!.reasoning).toContain('"90"');
  });
});

describe("summarizeClaims / blocksAutoApproval", () => {
  it("keeps an empty set clear", () => {
    expect(summarizeClaims([])).toEqual({ verified: 0, needs_review: 0, ungrounded: 0 });
    expect(blocksAutoApproval([])).toBe(false);
  });
});

describe("wording and source scope", () => {
  const sourceUrl = "https://example.com/plans";
  function verify(claim: string, evidenceSnippet: string, proposed = claim) {
    const hunks = [{ ...hunk("See what is included.", proposed), citedUrls: [sourceUrl] }];
    return finalizeClaims(
      [judgement({ claim, evidenceSnippet, sourceUrl, claimType: "capability" })],
      hunks, { facts: [], pageTextByUrl: { [sourceUrl]: evidenceSnippet } }, extractNewClaimTokens(hunks),
    );
  }

  it.each([
    "Experience is the gap most AI drafts leave open.",
    "We are the only provider with local exports.",
    "Backups always complete successfully.",
    "Our engine is faster than every alternative.",
    "We never store your data.",
  ])("retains the sentence when the verifier misses %s", (sentence) => {
    const hunks = [hunk("Read the guide.", "Read the guide. " + sentence)];
    const out = finalizeClaims([], hunks, CORPUS, []);
    expect(out).toEqual([expect.objectContaining({
      claim: sentence, claimType: "other", origin: "deterministic", status: "needs_review",
    })]);
    expect(blocksAutoApproval(out)).toBe(true);
  });

  it("ignores unchanged statements, examples in code, URLs, questions and ordinary instructions", () => {
    const text = "Most teams review changes.";
    const hunks = [hunk(text, text + "\n\nAlways check the [source](https://example.com/only). Use at most one link. Which tool is faster than ours?\n\n`we never fail`")];
    expect(finalizeClaims([], hunks, CORPUS, [])).toEqual([]);
  });

  it("checks each assertion even when the same keyword has already been verified", () => {
    const first = "Most users renew.";
    const out = verify(first, first, first + " Most visitors subscribe.");
    expect(out.map((c) => [c.claim, c.status])).toEqual([[first, "verified"], ["Most visitors subscribe.", "needs_review"]]);
  });

  it.each([
    ["Most users renew.", "Some users renew."],
    ["Most buyers renew.", "Most sellers renew."],
    ["The Basic plan includes SSO.", "The Enterprise plan includes SSO."],
    ["Users can export data.", "Only Enterprise customers can export data."],
    ["Backups cost $15/month.", "Backups cost $15/year."],
    ["Teams save 40%.", "Teams save up to 40%."],
    ["Teams save 40%.", "Teams save 40% when billed annually."],
    ["We support 40 seats.", "We support 40% of users."],
    ["We support 40 seats.", "We support 40k seats."],
    ["We support 40 seats.", "We support 40+ seats."],
    ["The trial requires no sales call.", "The trial lasts five days."],
    ["The app supports exports.", "The app does not support exports."],
    ["Acme integrates with Stripe.", "Acme integrates with HubSpot."],
  ])("routes an authentic but insufficient quote to review for %s ← %s", (claim, quote) => {
    const out = verify(claim, quote);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: "needs_review", downgradedFrom: "verified", evidenceVerbatim: true });
  });

  it("keeps the date attached to a statistic while allowing a date to disappear with the figure", () => {
    const original = "Our 2024 survey found 38% of subscribers renew.";
    const hunks = [hunk(original, "Our survey found 38 percent of subscribers renew."),
      hunk(original, "Read our annual report."), hunk(original, "In 2024, 38% of subscribers renewed.")];
    const out = finalizeClaims([], hunks, CORPUS, []);
    expect(out).toEqual([expect.objectContaining({ hunkIndex: 0, claimType: "date", reasoning: expect.stringContaining("2024") })]);
  });

  it("distinguishes content review from technical fixes, including adjacent sentences", () => {
    const claim = "A human review runs before anything goes live.";
    const quote = "We generate each page and run a human review before anything goes live.";
    const [checked] = verify(claim, quote, "We queue one-click technical fixes. " + claim);
    expect(checked).toMatchObject({ status: "needs_review", evidenceVerbatim: true });
    expect(checked?.reasoning).toContain("technical fixes");
    expect(verify(claim, "We queue technical fixes. " + claim, "We queue technical fixes. " + claim)[0]?.status).toBe("verified");
    expect(verify("A human reviews generated pages.", quote)[0]?.status).toBe("verified");
  });

  it("requires a cited source for the specific edit when the target page is known", () => {
    const quote = "Team accounts include automatic backups.";
    const hunks = [hunk("See our plans.", quote), { ...hunk("See our plans.", quote), citedUrls: [sourceUrl] }];
    const out = finalizeClaims([0, 1].map((hunkIndex) => judgement({ hunkIndex, claim: quote, evidenceSnippet: quote, sourceUrl })),
      hunks, { selfUrl: BLOG_URL, facts: [], pageTextByUrl: { [sourceUrl]: quote } }, []);
    expect(out.map((c) => c.status)).toEqual(["needs_review", "verified"]);
  });

  it("catches removal of a limit even when the amount is unchanged and the verifier is silent", () => {
    const hunks = [hunk("Teams can save up to 40% on renewals.", "Teams can save 40% on renewals.")];
    const out = finalizeClaims([], hunks, CORPUS, extractNewClaimTokens(hunks));
    expect(out[0]).toMatchObject({ status: "needs_review", claim: hunks[0]!.proposedText });
    expect(out[0]?.reasoning).toContain("up to");
  });

  it.each(["The Basic plan includes SSO.", "Teams save up to 40% when billed annually.", "Most users renew."])(
    "preserves strong matching evidence for %s", (text) => {
      expect(verify(text, text).map((c) => c.status)).toEqual(["verified"]);
    },
  );
});
