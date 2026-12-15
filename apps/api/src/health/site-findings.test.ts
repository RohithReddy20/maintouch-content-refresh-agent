/**
 * Site-level findings: offer-copy contradictions and cannibalization clusters.
 * Pure detection tests use verbatim maintouch.com lines (crawled Dec 2026); DB tests use throwaway workspaces only.
 */
import { randomUUID } from "node:crypto";
import { testApp, json } from "../routes/test-helpers.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { pages, brandFacts, brandProfiles, gscMetrics, refreshRuns, runSteps, workspaces } from "../db/schema.js";
import { cleanupFixture, fixtureProfile, fixtureSite } from "../refresh/test-fixtures.js";
import {
  analyzeOfferCopy,
  brandMatcher,
  clusterId,
  findCannibalizationClusters,
  findOfferCopyContradictions,
  offerClaimsInSentence,
  scanOfferCopy,
  sentenceHolder,
  SUPERSEDED_RUN_ERROR,
  topicPhrase,
} from "./site-findings.js";
import { createTestWorkspace, type TestWorkspace } from "./test-support.js";

const db = getDb();
const created: string[] = [];
const claims = (s: string) => offerClaimsInSentence(s).claims.map((c) => `${c.class}=${c.value}`);
const acme = brandMatcher(["Acme", "acme.example"]);

afterAll(async () => {
  for (const id of created) await cleanupFixture(db, id);
  await closeDb();
});

describe("offer phrase classes (verbatim maintouch.com lines)", () => {
  it("classifies free tier, free-for-period, free quota, trial length and discount", () => {
    expect(claims("The free tier tracks 35 prompts across all five AI engines for one full year, no credit card required.")).toEqual([
      "free_tier=free tier",
      "free_for_period=1 year",
      "free_prompt_quota=35 prompts",
    ]);
    expect(claims("Maintouch tracks all five engines free (35 prompts, one year, no credit card) and runs the full execution layer in the same system.")).toEqual([
      "free_for_period=1 year",
      "free_prompt_quota=35 prompts",
    ]);
    expect(claims("Offers a free AI visibility tier: 35 prompts tracked across all five engines for a full year, no credit card required.")).toEqual([
      "free_tier=free tier",
      "free_for_period=1 year",
      "free_prompt_quota=35 prompts",
    ]);
    expect(claims("Analytics & Visibility comes with a 5-day free trial.")).toEqual(["trial_length=5 days"]);
    expect(claims("Analytics starts at $149/month with a five-day trial.")).toEqual(["trial_length=5 days"]);
    expect(claims("Start free trial")).toEqual(["trial_length=unspecified"]);
    expect(claims("Analytics & Visibility starts at $149/month, with 2 months free when you pay annually.")).toEqual(["discount=2 months free"]);
    expect(claims("Save 20% off with annual billing.")).toEqual(["discount=20% off"]);
  });

  it("ignores rates, paid-plan quotas, content assets, non-offer percentages and negations", () => {
    expect(claims("That covers 135 tracked prompts, 5,300 prompt runs a month, up to five AI models and 5,000 agent credits.")).toEqual([]);
    expect(claims("Use benchmark CTRs with a 10–15% discount on informational queries.")).toEqual([]);
    expect(claims("Download our free SEO checklist with 50 keywords to research.")).toEqual([]);
    expect(claims("Error-free schema tracked for a full year across 40 pages.")).toEqual([]);
    const negated = offerClaimsInSentence("There is no permanent free tier and no monthly billing path.");
    expect(negated.claims).toEqual([]);
    expect(negated.negated).toBeGreaterThan(0);
    expect(claims("Profound does not offer a free trial.")).toEqual([]);
  });
});

describe("free quota amounts and renewal periods", () => {
  const quotas = (text: string) => offerClaimsInSentence(text).claims.filter(c => c.class === "free_prompt_quota").map(c => c.value);
  const compare = (pricing: string) => analyzeOfferCopy({
    workspaceId: "w", brandTokens: ["Acme"], pricingFacts: [],
    pages: [{ url: "https://acme.example/blog/a", markdown: "Acme offers a free plan with 2,400 credits per month." }],
    pricingPages: [{ url: "https://acme.example/pricing", markdown: "# Free plan\n" + pricing }],
  });

  it("recognizes free on the quantity and matches equivalent periods", () => {
    for (const phrase of ["2,400 free credits every month", "2400 free credits monthly", "2,400 free monthly credits", "2,400 free credits / month"]) {
      expect(quotas(phrase)).toEqual(["2400 credits per month"]);
      expect(compare(phrase)).toBeNull();
    }
    expect(quotas("Our free plan includes 50 searches each day.")).toEqual(["50 searches per day"]);
  });

  it("keeps different units, amounts and ambiguous or conflicting periods reviewable", () => {
    for (const phrase of ["2,400 free searches every month", "240 free credits every month", "2,400 free credits every week",
      "2,400 free credits", "2,400 free credits once", "2,400 free credits annually", "2400 credits per month on the paid plan"]) {
      const finding = compare(phrase);
      expect(finding?.classes.find(c => c.class === "free_prompt_quota")?.contradictingPages, phrase).toBe(1);
    }
  });

  it("keeps free counts in their own clause and ignores negated or paid allowances", () => {
    expect(quotas("Get 50 free credits per month and Pro offers 5,000 credits per month.")).toEqual(["50 credits per month"]);
    expect(quotas("Our free tier includes 5 seats, while paid plans include 20 seats.")).toEqual(["5 seats"]);
    expect(quotas("Our free plan is available, premium includes 1200 credits.")).toEqual([]);
    expect(quotas("The paid plan includes 500 credits per month and 2 free reports per week.")).toEqual(["2 reports per week"]);
    expect(quotas("We do not give you 40 free credits.")).toEqual([]);
    expect(quotas("We have 25 free credits once.")).toEqual(["25 credits once"]);
    expect(quotas("Get a one-time grant of 40 free credits.")).toEqual(["40 credits once"]);
    expect(quotas("The paid plan gives you 200 free credits monthly.")).toEqual([]);
  });
});

describe("offer attribution", () => {
  const mt = brandMatcher(["maintouch", "maintouch.com"]);
  it("separates the brand's offers from third parties and generic statements", () => {
    expect(sentenceHolder("Otterly.ai offers a free tier with basic prompt tracking, but free tools typically cap prompt volume.", mt)).toBe("third_party");
    expect(sentenceHolder("Profound's 7-day trial runs 50 prompts per day across ChatGPT, Gemini, and Google AI Overviews.", mt)).toBe("third_party");
    expect(sentenceHolder("With Profound, the 7-day trial ends with no ongoing tracking.", mt)).toBe("third_party");
    expect(sentenceHolder("Profound no longer offers self-serve access after its 7-day trial.", mt)).toBe("third_party");
    expect(sentenceHolder("Maintouch's free tier tracks 35 prompts across all five AI engines (including Claude) for one year.", mt)).toBe("brand");
    expect(sentenceHolder("You also get access to our free AI visibility tracker, which tracks 50 prompts for a full year.", mt)).toBe("brand");
    expect(sentenceHolder("Free tiers usually cap output volume or lock features like SEO optimization.", mt)).toBe("generic");
    // Engine names in a brand sentence are not offer holders.
    expect(sentenceHolder("The free tier tracks 35 prompts across ChatGPT, Google Gemini, Perplexity, and Claude for a full year.", mt)).toBe("implicit");
    // "our breakdown" is not the brand holding an offer.
    expect(sentenceHolder("Reported brand access starts with a seven-day trial; see our breakdown of Profound AI pricing.", mt)).toBe("implicit");
  });

  it("resolves implicit sentences from the section / paragraph subject and skips ambiguous contexts", () => {
    const md = [
      "# Best AI visibility tools",
      "",
      "## 1. Rivalytics",
      "",
      "Rivalytics has a 14-day free trial. Their free plan tracks 10 prompts.",
      "",
      "### Pricing",
      "",
      "- A limited free plan, Starter at $49 per month",
      "",
      "| Tool | Free tier | Trial |",
      "| --- | --- | --- |",
      "| Rivalytics | Yes | 14-day free trial |",
      "",
      "## 2. Acme",
      "",
      "Acme offers a free tier: 35 prompts free for a full year.",
      "",
      "## Getting started",
      "",
      "The free tier tracks 35 prompts across five engines for one full year.",
      "",
      "Start your 7-day free trial today.",
      "",
      "### Does Rivalytics offer a free tier?",
      "",
      "Most tools offer a free plan with tight limits.",
    ].join("\n");
    const scan = scanOfferCopy(md, acme);
    expect([...new Set(scan.claims.map((c) => `${c.class}=${c.value}`))].sort()).toEqual([
      "free_for_period=1 year",
      "free_prompt_quota=35 prompts",
      "free_tier=free tier",
    ]);
    expect(scan.claims.every((c) => c.sentence.includes("35 prompts"))).toBe(true);
    // Rivalytics sentence, "Their free plan", the list item under its sub-heading, the table header + row.
    expect(scan.skipped.thirdParty).toBe(5);
    // "Start your 7-day free trial today." has no holder: trials need explicit attribution.
    expect(scan.skipped.ambiguous).toBe(1);
    expect(scan.skipped.question).toBe(1);
    expect(scan.skipped.generic).toBe(1);
  });
});

describe("scanOfferCopy: comparison tables with one column per tool", () => {
  const acme = brandMatcher(["acme"]);
  it("attributes each cell to its column (verbatim shape of maintouch.com/blogs/airops-alternatives)", () => {
    const md = [
      "| Feature | AirOps | Acme | Copy.ai |",
      "| --- | --- | --- | --- |",
      "| AI Visibility Tracking (Multi-Engine) | ChatGPT only on Solo (free sign-up available); multi-engine needs Pro tier | All five engines (ChatGPT, Gemini, AI Overviews, Perplexity, Claude), free tier available | No |",
      "| Free Tier | Free plan with 3 seats | No | Limited free plan |",
      "",
      "AirOps is a workflow tool.",
    ].join("\n");
    const scan = scanOfferCopy(md, acme);
    expect(scan.claims.map((c) => `${c.class}=${c.value}`)).toEqual(["free_tier=free tier"]);
    expect(scan.claims[0]!.sentence).toContain("free tier available");
    // "Free plan with 3 seats" (AirOps column) and "Limited free plan" (Copy.ai column); the "Free Tier" row label is not a claim.
    expect(scan.skipped.thirdParty).toBe(2);
  });

  it("leaves row-per-tool tables (no brand column) to the row rules", () => {
    const md = ["| Tool | Free tier |", "| --- | --- |", "| Otterly.ai | Free tier with basic prompt tracking |"].join("\n");
    expect(scanOfferCopy(md, acme).claims).toEqual([]);
  });
});

describe("analyzeOfferCopy (pure)", () => {
  const pricingPages = [{ url: "https://acme.example/pricing", markdown: "## Pro\n\n$99 /month\n\nPro comes with a 5-day free trial." }];
  it("returns null when every brand claim is supported by the pricing reference", () => {
    expect(
      analyzeOfferCopy({
        workspaceId: "w",
        pages: [{ url: "https://acme.example/blogs/a", markdown: "Acme Pro comes with a 5-day free trial." }],
        pricingPages,
        pricingFacts: [],
        brandTokens: ["Acme"],
      }),
    ).toBeNull();
  });
  it("returns null without any pricing reference", () => {
    expect(
      analyzeOfferCopy({ workspaceId: "w", pages: [{ url: "https://acme.example/blogs/a", markdown: "Acme has a free tier." }], pricingPages: [], pricingFacts: [], brandTokens: ["Acme"] }),
    ).toBeNull();
  });
});

describe("findOfferCopyContradictions (Postgres, synthetic workspace)", () => {
  let ws: TestWorkspace;
  const freeTierPosts = ["/blogs/f1", "/blogs/f2", "/blogs/f3", "/blogs/f4", "/blogs/f5", "/blogs/f6"];

  beforeAll(async () => {
    const pagesInput = [
      { path: "/pricing", pageType: "pricing" as const, locked: true, markdown: "# Pricing\n\n## Pro\n\n$99 /month (starting)\n\n### Is there a free trial?\n\nPro comes with a 5-day free trial.\n\nSave 20% off with annual billing." },
      ...freeTierPosts.map((path, i) => ({
        path,
        markdown: `# Post ${i}\n\nSome advice about SEO.\n\n${i % 2 === 0 ? "Acme's free tier tracks 25 projects free for a full year, no credit card required." : "The free tier covers 25 projects for one full year at no cost."}`,
      })),
      { path: "/blogs/ok1", markdown: "# OK\n\nAcme Pro comes with a 5-day free trial." },
      { path: "/blogs/ok2", markdown: "# OK 2\n\nAcme offers 20% off annual plans." },
      { path: "/blogs/trial", markdown: "# Trial\n\nAcme offers a 14-day free trial on every plan." },
      { path: "/blogs/discount", markdown: "# Deal\n\nAcme gives you 30% off for the first year." },
      { path: "/blogs/rival", markdown: "# Rival\n\nRivalytics offers a free plan forever. Rivalytics has a 30-day free trial." },
      { path: "/blogs/plain", markdown: "# Plain\n\nNothing about offers here." },
    ];
    ws = await createTestWorkspace(db, { pages: pagesInput });
    created.push(ws.workspaceId);
    const site = fixtureSite();
    const [profile] = await db
      .insert(brandProfiles)
      .values({
        workspaceId: ws.workspaceId,
        version: 1,
        active: true,
        profile: { ...fixtureProfile(site), brandName: "Acme", domain: new URL(ws.siteUrl).hostname },
        sourcePageUrls: [ws.urlOf("/pricing")],
        extractionModel: "fixture",
      })
      .returning({ id: brandProfiles.id });
    await db.insert(brandFacts).values([
      {
        workspaceId: ws.workspaceId,
        brandProfileId: profile!.id,
        sourcePageId: ws.pageIds["/pricing"]!,
        category: "pricing",
        statement: "Acme Pro starts at $99 per month.",
        sourceUrl: ws.urlOf("/pricing"),
        evidenceSnippet: "$99 /month (starting)",
        confidence: 0.95,
        verifiedVerbatim: true,
      },
      {
        workspaceId: ws.workspaceId,
        brandProfileId: profile!.id,
        sourcePageId: ws.pageIds["/pricing"]!,
        category: "pricing",
        statement: "Acme Pro includes a 5-day free trial.",
        sourceUrl: ws.urlOf("/pricing"),
        evidenceSnippet: "Pro comes with a 5-day free trial.",
        confidence: 0.95,
        verifiedVerbatim: true,
      },
    ]);
  });

  it("reports per-class counts, sorted URLs, examples, pricing evidence and the decision-(a) recommendation", async () => {
    const f = (await findOfferCopyContradictions(db, ws.workspaceId))!;
    expect(f).not.toBeNull();
    expect(f.id).toBe(`offer_copy_contradiction:${ws.workspaceId}`);
    expect(f.scannedPages).toBe(12);
    const expected = [...freeTierPosts, "/blogs/trial", "/blogs/discount"].map((p) => ws.urlOf(p)).sort();
    expect(f.affectedUrls).toEqual(expected);
    expect(f.affectedPages).toBe(8);
    expect(f.pagesWithOfferLanguage).toBe(9); // + the competitor post before attribution

    const byClass = Object.fromEntries(f.classes.map((c) => [c.class, c]));
    expect(byClass.free_tier).toMatchObject({ status: "contradicted", contradictingPages: 6, referenceValues: [] });
    expect(byClass.free_for_period).toMatchObject({ status: "contradicted", contradictingPages: 6, claimedValues: [{ value: "1 year", pages: 6, supported: false }] });
    expect(byClass.free_prompt_quota).toMatchObject({ status: "contradicted", contradictingPages: 6, claimedValues: [{ value: "25 projects", pages: 6, supported: false }] });
    expect(byClass.trial_length).toMatchObject({
      status: "contradicted",
      contradictingPages: 1,
      urls: [ws.urlOf("/blogs/trial")],
      referenceValues: ["5 days"],
      claimedValues: [
        { value: "14 days", pages: 1, supported: false },
        { value: "5 days", pages: 1, supported: true },
      ],
    });
    expect(byClass.discount).toMatchObject({ status: "contradicted", urls: [ws.urlOf("/blogs/discount")], referenceValues: ["20% off"] });
    expect(byClass.free_for_period!.urls).toEqual(freeTierPosts.map((p) => ws.urlOf(p)).sort());
    expect(byClass.free_for_period!.examples[0]!.sentence).toMatch(/25 projects/);
    expect(f.affectedUrls).not.toContain(ws.urlOf("/blogs/rival"));
    expect(f.excludedSentences.thirdParty).toBeGreaterThanOrEqual(1);

    expect(f.pricing.urls).toEqual([ws.urlOf("/pricing")]);
    expect(f.pricing.offers.trial_length).toEqual(["5 days"]);
    expect(f.pricing.evidence.map((e) => e.text)).toEqual(expect.arrayContaining(["Pro comes with a 5-day free trial.", "$99 /month (starting)", "Acme Pro starts at $99 per month."]));
    expect(f.pricing.evidence.find((e) => e.source === "brand_fact")!.factId).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.decision).toBe("keep_offer_copy_locked");
    expect(f.routeTo).toBe("pricing_owner");
    expect(f.recommendation).toMatch(/pricing owner/);
    expect(f.summary).toMatch(/^8 of 12 blog pages have offers to check against \/pricing/);
    expect(f.reviews?.map(row => row.url).sort()).toEqual(f.affectedUrls);
  });

  it("records owner decisions separately and reopens them if the evidence changes", async () => {
    const app = testApp(db);
    const read = async () => (await findOfferCopyContradictions(db, ws.workspaceId))!.reviews!.find(p => p.url === ws.urlOf("/blogs/trial"))!;
    const row = await read();
    expect(row.excerpts).toContainEqual(expect.objectContaining({ offer: "14 days", reference: ["5 days"] }));
    const body = { pageId: row.pageId, decision: "valid", evidenceHash: row.evidenceHash, previousId: null, note: "Seasonal campaign" };
    const save = (data: object) => app.request(`/api/workspaces/${ws.workspaceId}/brand/offers`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
    await json(await save({ ...body, note: " " }), 400);
    await json(await save({ ...body, pageId: randomUUID() }), 404);
    const { id } = await json<{ id: string }>(await save(body), 201);
    await json(await save(body), 409);
    expect((await read()).latest).toMatchObject({ current: true, decision: "valid", id });
    const [prior] = await db.select().from(pages).where(eq(pages.id, ws.pageIds["/pricing"]!));
    try {
      await db.update(pages).set({ markdown: prior!.markdown + " Updated plans." }).where(eq(pages.id, prior!.id));
      const changed = await read();
      expect(changed.latest?.current).toBe(false);
      await json(await save({ ...body, previousId: id }), 409);
      await json(await save({ ...body, evidenceHash: changed.evidenceHash, previousId: id, decision: "unresolved" }), 201);
      expect((await read()).latest).toMatchObject({ current: true, decision: "unresolved" });
    } finally {
      await db.update(pages).set({ markdown: prior!.markdown }).where(eq(pages.id, prior!.id));
    }
  });
});

describe("findCannibalizationClusters (Postgres, synthetic drafting outputs)", () => {
  let ws: TestWorkspace;
  const conflict = (candidate: string, competingUrl: string, severity: "block" | "warn", matchedText = candidate) => ({
    candidate,
    competingUrl,
    matchedField: "keyword" as const,
    matchedText,
    similarity: severity === "block" ? 0.74 : 0.5,
    tokenOverlap: 0.8,
    severity,
  });

  beforeAll(async () => {
    ws = await createTestWorkspace(db, {
      pages: [
        { path: "/blogs/structured-data-guide", title: "Structured Data for AI Search" },
        { path: "/blogs/schema-citations", title: "Schema Markup and AI Citations" },
        { path: "/blogs/schema-search", title: "How Schema Gets You Cited" },
        { path: "/blogs/profound-alternatives", title: "Profound Alternatives" },
        { path: "/blogs/profound-vs", title: "Rivalytics Review" },
        { path: "/blogs/email-basics", title: "Email Marketing Basics" },
        { path: "/blogs/seo-funnel", title: "SEO Funnel Guide (December 2026)" },
        { path: "/blogs/funnel-stages", title: "SEO Funnel Guide: TOFU to BOFU | Acme" },
        { path: "/blogs/acme-vs-rival", title: "Acme vs Rivalytics (Dec 2026)" },
        { path: "/blogs/acme-vs-peec", title: "Acme vs Peec: Best AEO Dec 2026" },
        { path: "/platform/overview", pageType: "platform", title: "SEO Funnel Guide (December 2026)" },
      ],
      workspace: { name: "Acme" },
    });
    created.push(ws.workspaceId);
    const u = ws.urlOf;
    const insertRun = async (path: string, extra: Partial<typeof refreshRuns.$inferInsert> = {}) =>
      (await db.insert(refreshRuns).values({ workspaceId: ws.workspaceId, pageId: ws.pageIds[path]!, trigger: "manual", state: "awaiting_approval", ...extra }).returning({ id: refreshRuns.id }))[0]!.id;
    const drafting = (runId: string, conflicts: unknown[], startedAt: Date, status: "succeeded" | "failed" = "succeeded") =>
      db.insert(runSteps).values({ refreshRunId: runId, step: "drafting", status, startedAt, output: { cannibalization: { hunksWithConflicts: 0, conflicts: [], targetQueryConflicts: conflicts } } });

    const run1 = await insertRun("/blogs/structured-data-guide");
    await drafting(run1, [conflict("old attempt query", u("/blogs/email-basics"), "block")], new Date("2026-12-01T10:00:00Z"));
    await drafting(
      run1,
      [
        conflict("structured data for ai search", u("/blogs/schema-citations"), "block", "structured data for ai search citations"),
        conflict("schema markup for ai search", u("/blogs/schema-search"), "block"),
        conflict("email tips", u("/blogs/email-basics"), "warn"),
      ],
      new Date("2026-12-01T11:00:00Z"),
    );
    const superseded = await insertRun("/blogs/profound-vs", { state: "rejected", trigger: "m1_eval", error: SUPERSEDED_RUN_ERROR });
    await drafting(superseded, [conflict("email", u("/blogs/email-basics"), "block")], new Date("2026-12-01T09:00:00Z"));
    const run3 = await insertRun("/blogs/profound-vs", { state: "failed", error: "judge timed out" });
    await drafting(run3, [conflict("profound aeo vs alternatives", u("/blogs/profound-alternatives"), "block", "profound alternatives")], new Date("2026-12-02T09:00:00Z"));
    const run4 = await insertRun("/blogs/email-basics", { state: "failed", error: "draft failed" });
    await drafting(run4, [conflict("email", u("/blogs/seo-funnel"), "block")], new Date("2026-12-02T10:00:00Z"), "failed");

    // Deliberately give a later page more sample clicks.
    await db.insert(gscMetrics).values(
      [
        ["/blogs/schema-citations", 120],
        ["/blogs/structured-data-guide", 40],
        ["/blogs/schema-search", 1000],
      ].map(([path, clicks]) => ({
        workspaceId: ws.workspaceId,
        pageId: ws.pageIds[path as string]!,
        url: u(path as string),
        query: "schema",
        date: "2026-11-23",
        clicks: clicks as number,
        impressions: (clicks as number) * 20,
        ctr: 0.05,
        position: 6,
        source: "fixture_replay" as const,
      })),
    );
  });

  it("groups block-level target-query conflicts of the latest drafting step of non-superseded runs with union-find", async () => {
    const clusters = await findCannibalizationClusters(db, ws.workspaceId);
    const u = ws.urlOf;
    expect(clusters.map((c) => c.urls)).toEqual([
      [u("/blogs/schema-citations"), u("/blogs/schema-search"), u("/blogs/structured-data-guide")],
      [u("/blogs/funnel-stages"), u("/blogs/seo-funnel")],
      [u("/blogs/profound-alternatives"), u("/blogs/profound-vs")],
    ]);
    const schema = clusters[0]!;
    expect(schema.id).toBe(clusterId(schema.urls));
    expect(schema.id).toMatch(/^cannibalization_cluster:[0-9a-f]{12}$/);
    expect(schema).toMatchObject({ severity: "block", sources: ["run_target_query"], topic: "structured data for ai search" });
    expect(schema.sharedQueries).toEqual(["schema markup for ai search", "structured data for ai search"]);
    expect(schema.sharedHeadings).toContain("structured data for ai search citations");
    expect(schema.runIds).toHaveLength(1);
    expect(schema.primaryUrl).toBe(u("/blogs/schema-citations"));
    expect(schema.primaryBasis).toMatch(/alphabetically/);
    expect(schema.observedQueries).toEqual([]);
    expect(schema.recommendation).toContain("Compare the reader");
    expect(schema.recommendation).not.toMatch(/canonical|redirect|consolidate/i);

    // Title overlap between blog pages (dates / brand suffix ignored); platform pages are out of scope.
    const funnel = clusters[1]!;
    expect(funnel.sources).toEqual(["page_title_overlap"]);
    expect(funnel.topic).toBe("seo funnel guide");
    expect(funnel.urls).not.toContain(u("/platform/overview"));

    // Not clustered: older drafting attempt, warn-level, superseded run, failed drafting step, brand+date-only overlap.
    const all = clusters.flatMap((c) => c.urls);
    expect(all).not.toContain(u("/blogs/email-basics"));
    expect(all).not.toContain(u("/blogs/acme-vs-rival"));
  });

  it("counts a shared search query only within one fresh, accepted Search Console sync", async () => {
    const batchId = randomUUID();
    const workspaceId = ws.workspaceId;
    const paths = ["/blogs/schema-citations", "/blogs/schema-search", "/blogs/structured-data-guide"];
    await db.insert(gscMetrics).values(paths.map((path, i) => ({
      workspaceId, pageId: ws.pageIds[path]!, url: ws.urlOf(path), query: "schema basics",
      date: "2026-11-23", clicks: 1, impressions: 20, ctr: 0.05, position: 6,
      source: "live_oauth" as const, batchId: i === 2 ? randomUUID() : batchId,
    })));
    const where = eq(workspaces.id, workspaceId);
    const observed = async () => (await findCannibalizationClusters(db, workspaceId))[0]!.observedQueries;
    try {
      await db.update(workspaces).set({ gscMode: "live_oauth", gscLastSyncAt: new Date(), gscBatchId: batchId }).where(where);
      expect(await observed()).toEqual([{ query: "schema basics", urls: paths.slice(0, 2).map(p => ws.urlOf(p)) }]);
      await db.update(workspaces).set({ gscLastSyncAt: new Date(Date.now() - 8 * 86_400_000) }).where(where);
      expect(await observed()).toEqual([]);
    } finally {
      await db.update(workspaces).set({ gscMode: "fixture_replay", gscLastSyncAt: null, gscBatchId: null }).where(where);
    }
  });

  it("topicPhrase strips dates, brand suffixes and the brand name", () => {
    const brand = brandMatcher(["Acme"]);
    expect(topicPhrase("SEO Funnel Guide (December 2026)", brand)).toBe("seo funnel guide");
    expect(topicPhrase("Best AI SEO Tools That Actually Execute [December 2026 Update]", brand)).toBe("best ai seo tools that actually execute");
    expect(topicPhrase("Acme vs Peec: Best AEO Dec 2026", brand)).toBe("vs peec");
  });
});
