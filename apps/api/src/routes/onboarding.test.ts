import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { brandFacts, brandProfiles, pages, workspaces } from "../db/schema.js";
import { MockProvider } from "../llm/mock.js";
import type { OnboardingStatus } from "../onboarding/service.js";
import { cannedJudge } from "../refresh/test-fixtures.js";
import { QUEUES } from "../worker/queues.js";
import { dropTestSchema, testEngine, testSchemaName, waitFor, waitForRunState } from "../worker/test-helpers.js";
import { json, testApp } from "./test-helpers.js";

const db = getDb();
const schema = testSchemaName();
const site = `https://roastery-${randomUUID()}.example.org`;
const cleanupSites = [site];
const sourceFact = "North Pier roasts coffee in small batches.";
const sourceSentence = "Use clean water to brew coffee.";
const articlePath = "/docs/brewing";
const requests: string[] = [];

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait };
}

const crawlGate = gate();
const brandGate = gate();
let failBrand = true;

const llm = new MockProvider({
  responder: async (call) => {
    if (call.purpose !== "brand_profile_synthesis") return undefined;
    await brandGate.wait;
    if (failBrand) throw new Error("Brand provider temporarily unavailable");
    return {
      brandName: "North Pier", domain: new URL(site).hostname, positioning: sourceFact,
      voice: { toneDescriptors: ["direct"], guidelines: [], excerpts: [] },
      icp: { summary: "Coffee drinkers", roles: [], companyTypes: [], painPoints: [] },
      allowedClaims: [sourceFact], bannedClaims: [], competitorFraming: [], competitors: [], lockedPages: [], lockedSections: [],
    };
  },
  responses: {
    PageFacts: { facts: [{ category: "company", statement: sourceFact, evidenceSnippet: sourceFact, confidence: 1 }] },
    draft_hunks: {
      summary: "Clarify the brewing instructions.", targetQueries: [], hunks: [{
        sectionHeading: "Preparation", anchor: "preparation", changeType: "tighten_structure",
        originalText: sourceSentence, proposedText: "Brew coffee with clean water.",
        rationale: "Make the instruction direct.", evidenceSignals: [], citedUrls: [], riskLevel: "low",
      }],
    },
    verify_claims: { claims: [] },
    judge: cannedJudge(1),
  },
});

const opts = { schema, llm, workspaceIds: [], jobRetry: { retryLimit: 0, retryDelay: 0, retryBackoff: false } };
const api = testEngine(db, { ...opts, runWorkers: false });
const worker = testEngine(db, {
  ...opts,
  crawlFetcherOptions: {
    minDelayMs: 0, maxRetries: 0,
    fetchImpl: async (input) => {
      const url = new URL(input);
      expect(url.origin).toBe(site);
      requests.push(url.pathname);
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
      if (url.pathname === "/sitemap.xml") {
        const entries = ["/", articlePath, "/research", "/research/coffee-storage", "/resources/promo-terms", "/pricing", "/products/roaster"].map((path) => `<url><loc>${site}${path}</loc></url>`).join("");
        return new Response(`<urlset>${entries}</urlset>`, { headers: { "content-type": "application/xml" } });
      }
      await crawlGate.wait;
      const title = url.pathname === articlePath ? "Brewing guide" : url.pathname === "/" ? "North Pier Coffee" : url.pathname.slice(1);

      const html = `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${sourceFact}</p>
        <p><a href="#brew">How to brew</a></p><span id="brew-instructions"></span>
        <h2>Preparation</h2><p>${sourceSentence} Start with freshly roasted beans and store them in an airtight jar before brewing.</p></main></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  },
});
const app = testApp(db, { engine: api, llm });

const post = (path: string, body: unknown, target = app) => target.request(`/api${path}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

beforeAll(async () => { await api.start(); }, 30_000);

afterAll(async () => {
  crawlGate.release();
  brandGate.release();
  await worker.stop();
  await api.stop();
  await db.delete(workspaces).where(inArray(workspaces.siteUrl, cleanupSites));
  await dropTestSchema(db, schema);
  await closeDb();
}, 30_000);

describe("website onboarding", () => {
  it("validates public origins and same-origin sitemaps before creating anything", async () => {
    for (const body of [
      {}, { siteUrl: "https://127.0.0.1" }, { siteUrl: "http://localhost" },
      { siteUrl: "ftp://coffee.example.org" }, { siteUrl: "https://user:pass@coffee.example.org" },
      { siteUrl: site + "/?view=admin" }, { siteUrl: site + "/#news" },
      { siteUrl: site, sitemapUrl: "https://elsewhere.example.org/map.xml" }, { siteUrl: site, name: " " },
    ]) {
      await json(await post("/workspaces", body), 400);
    }
    await json(await post("/workspaces", { siteUrl: site }, testApp(db)), 503);
    expect(await db.select().from(workspaces).where(eq(workspaces.siteUrl, site))).toHaveLength(0);
    await json(await app.request(`/api/workspaces/${randomUUID()}/onboarding`), 404);
  });

  it("rolls back workspace creation if the queue write fails", async () => {
    const queue = vi.spyOn(api, "enqueueOnboarding").mockRejectedValueOnce(new Error("queue unavailable"));
    try {
      await json(await post("/workspaces", { siteUrl: site }), 500);
      expect(await db.select().from(workspaces).where(eq(workspaces.siteUrl, site))).toHaveLength(0);
    } finally { queue.mockRestore(); }
  });

  it("creates once, survives an API restart, imports the site, retries brand extraction and refreshes the new page", async () => {
    const creates = await Promise.all([post("/workspaces", { siteUrl: site + articlePath }), post("/workspaces", { siteUrl: site.toUpperCase() + articlePath })]);
    const [created, duplicate] = creates.sort((a, b) => a.status - b.status);
    const first = await json<OnboardingStatus>(created!, 201);
    expect(first).toMatchObject({ status: "queued", pageCount: 0, brandProfileId: null, error: null });
    const ws = first.workspaceId;
    expect(await json(await app.request(`/api/workspaces/${ws}`))).toMatchObject({ github: { mode: "local", effectiveMode: "local" } });
    const path = `/workspaces/${ws}/onboarding`;
    expect(await json(duplicate!, 409)).toMatchObject({ error: { code: "workspace_exists", details: { workspaceId: ws } } });
    expect(await json(await app.request(`/api/workspaces/${ws}`))).toMatchObject({
      name: new URL(site).hostname, siteUrl: site, sitemapUrl: site + "/sitemap.xml", schedule: { enabled: false },
    });
    await api.stop();
    // The API object still knows the schema with its queue connection stopped.
    const readStatus = async () => json<OnboardingStatus>(await app.request(`/api${path}`));
    expect(await readStatus()).toEqual(first);
    await api.start();
    expect(await json(await post(path, {}), 202)).toEqual(first);
    await json(await post(path, { sitemapUrl: site + "/different.xml" }), 409);
    expect(await json(await post(`/workspaces/${ws}/refresh`, {}), 409)).toMatchObject({ error: { code: "workspace_not_ready" } });

    await worker.start();
    const waitPhase = (phase: OnboardingStatus["status"]) => waitFor(async () => {
      const current = await readStatus();
      if (current.status === "failed" && phase !== "failed") throw new Error(current.error ?? "Setup failed");
      return current.status === phase && current;
    }, { what: phase });
    await waitPhase("crawling");
    crawlGate.release();
    expect(await waitPhase("preview")).toMatchObject({ pageCount: 7 });
    expect(llm.calls).toHaveLength(0);
    const preview = await json<Awaited<ReturnType<typeof import("../onboarding/preview.js").importPreview>>>(
      await app.request(`/api${path}/preview`));
    expect(preview.coverage).toMatchObject({ discovered: 7, stored: 7, omitted: 0, failed: 0 });
    expect(preview.items.find(p => p.target)).toMatchObject({ path: articlePath, category: "editorial",
      jumpLinks: [{ current: "#brew", suggested: "#brew-instructions", label: "How to brew" }] });
    expect(preview.items.filter(p => p.category !== "editorial").every(p => !p.jumpLinks)).toBe(true);
    expect(preview.items.find(p => p.path === "/pricing")?.category).toBe("locked");
    const sourceIds = [preview.items.find(p => p.path === "/")!.id];
    await json(await post(path, { sourceIds: [randomUUID()] }), 400);
    await json(await post(path, { sourceIds: sourceIds.concat(sourceIds) }), 400);
    await json(await post(path, { sourceIds: [] }), 400);
    expect(llm.calls).toHaveLength(0);
    await json(await post(path, { sourceIds }), 202);
    expect(await waitPhase("extracting_brand")).toMatchObject({ pageCount: 7 });
    brandGate.release();
    expect(await waitPhase("failed")).toMatchObject({ pageCount: 7, error: expect.stringContaining("Brand provider temporarily unavailable") });

    failBrand = false;
    const priorRequests = [...requests];
    const retry = await Promise.all([post(path, { sourceIds }), post(path, { sourceIds })]);
    const retried = await Promise.all(retry.map((res) => json<OnboardingStatus>(res, 202)));
    expect(retried[0]!.jobId).toBe(retried[1]!.jobId);
    expect(retried[0]!.jobId).not.toBe(first.jobId);
    const ready = await waitPhase("ready");
    expect(ready).toMatchObject({ pageCount: 7, brandProfileId: expect.any(String), error: null });
    expect(requests).toEqual(priorRequests);
    expect(await db.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, ws))).toHaveLength(1);
    const facts = await db.select().from(brandFacts).where(eq(brandFacts.workspaceId, ws));
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ evidenceSnippet: sourceFact, verifiedVerbatim: true });
    await json(await post(path, {}), 202);
    expect(await api.pgBoss!.findJobs(QUEUES.crawl, { key: ws })).toHaveLength(3);
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls.map((call) => call.purpose).every((purpose) => purpose.startsWith("brand_"))).toBe(true);

    const [article] = await db.select().from(pages).where(and(eq(pages.workspaceId, ws), eq(pages.path, articlePath)));
    const ranked = await json<{ selected: { pageId: string }[]; ranked: { url: string; breakdown: { excluded: boolean } }[]; aeoBatchId: string | null }>(
      await app.request(`/api/workspaces/${ws}/priorities?limit=1`),
    );
    expect(ranked.aeoBatchId).toBeNull();
    expect(ranked.selected).toEqual([]);
    expect(ranked.ranked.find((r) => r.url.endsWith(articlePath))?.breakdown).toMatchObject({
      excluded: true, exclusionReasons: ["insufficient_evidence"],
    });
    expect(ranked.ranked.map((r) => new URL(r.url).pathname).sort()).toEqual([articlePath, "/research/coffee-storage", "/resources/promo-terms"]);
    expect(ranked.ranked.find((r) => r.url.endsWith("/promo-terms"))?.breakdown.excluded).toBe(true);
    const calls = llm.calls.length;
    await json(await post(`/workspaces/${ws}/refresh`, { limit: 1 }), 409);
    expect(llm.calls).toHaveLength(calls);
    const trigger = await json<{ started: { runId: string; pageId: string }[] }>(await post(`/workspaces/${ws}/refresh`, { pageId: article!.id }), 202);
    expect(trigger.started[0]!.pageId).toBe(article!.id);
    const run = await waitForRunState(db, trigger.started[0]!.runId, ["awaiting_approval", "failed"]);
    expect(run.state, run.error ?? "").toBe("awaiting_approval");
    expect(run.brandProfileId).toBe(ready.brandProfileId);
    expect(run.priorityBreakdown?.aeoGap).toBe(0);
    expect(run.priorityScore).not.toBeNull();
    await worker.stop();
    await json(await post(`/runs/${run.id}/reject`, { reason: "too_aggressive" }));
    const weekly = await api.runWeeklyTick(ws);
    expect(weekly.candidates).toBe(3);
    expect(weekly.started).toEqual([]);
    expect(weekly.warnings.join(" ")).toContain("select a page manually");
  }, 60_000);

  it("lets an incomplete workspace correct its sitemap without overwriting an existing workspace", async () => {
    await worker.stop();
    const legacy = `https://legacy-${randomUUID()}.example.org`;
    cleanupSites.push(legacy + "/");
    const [row] = await db.insert(workspaces).values({ name: "Existing site", siteUrl: legacy + "/", sitemapUrl: legacy + "/old.xml" })
      .returning({ id: workspaces.id });
    const duplicate = await json(await post("/workspaces", { siteUrl: legacy, name: "New name" }), 409);
    expect(duplicate).toMatchObject({ error: { code: "workspace_exists", details: { workspaceId: row!.id } } });
    const path = `/workspaces/${row!.id}/onboarding`;
    await json(await post(path, { sitemapUrl: site + "/sitemap.xml" }), 400);
    expect(await json(await post(path, { sitemapUrl: legacy + "/correct.xml" }), 202)).toMatchObject({ status: "queued" });
    expect(await json(await app.request(`/api/workspaces/${row!.id}`))).toMatchObject({
      name: "Existing site", sitemapUrl: legacy + "/correct.xml",
    });
    expect(await json(await post(`/workspaces/${row!.id}/aeo/probe`, {}), 409)).toMatchObject({ error: { code: "workspace_not_ready" } });
  });
});
