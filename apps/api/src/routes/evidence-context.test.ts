import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRunDetail } from "../api/queries/runs.js";
import { closeDb, getDb } from "../db/client.js";
import { claimVerifications, pages, refreshHunks, refreshRuns } from "../db/schema.js";
import { PoliteFetcher } from "../crawler/fetcher.js";
import { crawlSite, recordFetchFailure } from "../crawler/crawl.js";
import { isRetryable } from "../refresh/state-machine.js";
import { recrawlUrl, runCrawlJob } from "../worker/crawl.js";
import { getCallLimit } from "../llm/call-limit.js";
import { loadStepContext } from "../refresh/context.js";
import { publishPreconditions } from "../publish/service.js";
import { bulkApprove, reviewHunk } from "../feedback/review.js";
import { cleanupApiFixture, seedApiFixture, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
let site: SeededApiFixture;
beforeEach(async () => { site = await seedApiFixture(db); });
afterEach(async () => { await cleanupApiFixture(db, site); });
afterAll(closeDb);

async function source(markdown: string) {
  await db.update(pages).set({ markdown }).where(eq(pages.id, site.platformPageId));
}

async function claim(quote: string, statement: string, sourceUrl: string = site.site.urls.platform) {
  await db.update(claimVerifications).set({ sourceUrl, claim: statement, evidenceSnippet: quote })
    .where(eq(claimVerifications.factId, site.factId));
}

async function inspect() {
  const detail = await getRunDetail(db, site.runId);
  const hunk = detail.hunks[0]!;
  return { detail, hunk, record: hunk.claims.find(c => c.factId === site.factId)! };
}

describe("reading context does not grant new evidence", () => {
  it("displays adjacent conditions while preserving the short quote and blocking batch approval", async () => {
    const quote = "The studio offers trial passes.";
    const statement = "The trial needs no sales call.";
    await source(`Private section outside the quote.\n\n${quote} No sales call needed.\n\nUnrelated next paragraph.`);
    await claim(quote, statement);
    const { detail, hunk, record } = await inspect();
    expect(record).toMatchObject({
      status: "needs_review", evidenceSnippet: quote, evidenceVerbatim: true,
      context: { kind: "passage", before: "", after: " No sales call needed." },
    });
    expect(JSON.stringify(detail)).not.toMatch(/Private section outside|Unrelated next paragraph/);
    expect(hunk.approvalEligibility.eligible).toBe(false);
    expect((await bulkApprove(db, site.runId, { hunkIds: [hunk.id] })).approved).toEqual([]);
    const [persisted] = await db.select().from(claimVerifications).where(eq(claimVerifications.factId, site.factId));
    expect(persisted).toMatchObject({ status: "verified", evidenceSnippet: quote });
  });

  it("preserves the row and its plan labels, then flags ambiguity after a new crawl", async () => {
    const quote = "| Data exports | — | ✓ |";
    const markdown = ["| Options | Essentials | Plus |", "| --- | --- | --- |", quote].join("\n");
    await source(markdown);
    await claim(quote, "Data exports are included.");
    expect((await inspect()).record.context).toEqual({ kind: "table", columns: [
      { header: "Options", value: "Data exports" }, { header: "Essentials", value: "—" }, { header: "Plus", value: "✓" },
    ] });
    await source(markdown + "\n\n" + markdown);
    expect((await inspect()).record.context).toEqual({ kind: "multiple" });
    await source("Only subscribers can export files.");
    expect((await inspect()).record).toMatchObject({ status: "needs_review", context: { kind: "missing" } });
  });

  it("does not show another website's saved page or silently add context to a historical verdict", async () => {
    const other = await seedApiFixture(db);
    const quote = "A unique published clause.";
    try {
      await db.update(pages).set({ markdown: quote + " Other workspace content." }).where(eq(pages.id, other.platformPageId));
      await claim(quote, quote, other.site.urls.platform);
      const { record } = await inspect();
      expect(record.context).toEqual({ kind: "unavailable" });
      expect(record.sourceCrawledAt).toBeNull();
      expect(record.status).toBe("needs_review");
      expect(JSON.stringify(record)).not.toContain("Other workspace content");
      await source(quote + " Additional evidence.");
      await claim(quote, quote);
      await db.update(refreshRuns).set({ state: "rejected" }).where(eq(refreshRuns.id, site.runId));
      expect((await inspect()).record.context).toBeNull();
    } finally {
      await cleanupApiFixture(db, other);
    }
  });

  it("rechecks an unscoped assurance in an otherwise accepted edit through the same batch gate", async () => {
    const statement = "A human reviews everything before publication.";
    const snippet = "A human reviews event announcements before publication.";
    await source(snippet);
    await claim(snippet, statement);
    const id = site.hunkIds[0]!;
    await db.update(refreshHunks).set({ proposedText: "Enable ticket sales and send invitations. " + statement })
      .where(eq(refreshHunks.id, id));
    const { detail, record, hunk } = await inspect();
    expect(record).toMatchObject({ status: "needs_review", downgradedFrom: "verified" });
    expect(hunk.approvalEligibility.eligible).toBe(false);
    expect(detail.approval.bulkApprovableHunkIds).not.toContain(id);
    expect((await bulkApprove(db, site.runId, { hunkIds: [id] })).approved).toEqual([]);
  });
});

describe("failed recrawls suspend the last good text as evidence", () => {
  const fixture = (status: number, body = "", contentType = "text/html") => new PoliteFetcher({
    minDelayMs: 0, maxRetries: 0,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
      if (path === "/sitemap.xml") {
        return new Response(`<urlset><url><loc>${site.site.urls.platform}</loc></url></urlset>`,
          { headers: { "content-type": "application/xml" } });
      }
      if (status === 0) throw new Error("network fixture failure");
      return new Response(body, { status, headers: { "content-type": contentType } });
    },
  });
  const recrawl = (status: number, body?: string, type?: string) =>
    recrawlUrl(db, site.workspaceId, site.site.urls.platform, fixture(status, body, type));
  const getSource = async () => (await db.select().from(pages).where(eq(pages.id, site.platformPageId)))[0]!;
  it.each([404, 410, 503])("classifies targeted HTTP %s failures for the worker retry queue", async status => {
    const job = runCrawlJob(db, site.workspaceId, { urls: [site.site.urls.platform], fetcher: fixture(status) });
    await expect(job).rejects.toThrow("failed to recrawl");
    const failure = await job.catch(err => err);
    expect(isRetryable(failure)).toBe(status === 503);
  });

  it.each([404, 503, 0, 200])("keeps the last good copy, blocks batch approval, and excludes the source from the live fact store after %s", async status => {
    const before = await getSource();
    expect((await inspect()).hunk.approvalEligibility.eligible).toBe(true);
    await expect(recrawl(status, "unusable", "application/json")).rejects.toThrow();
    const saved = await getSource();
    expect(saved.latestFetchFailure).toMatchObject({ status: status >= 400 ? status : null });
    expect(saved.contentHash).toBe(before.contentHash);
    expect(saved.markdown).toBe(before.markdown);
    expect(saved.lastCrawledAt).toEqual(before.lastCrawledAt);
    const { record, hunk } = await inspect();
    expect(record).toMatchObject({ status: "needs_review", evidenceVerbatim: false, context: { kind: "unavailable" } });
    expect(hunk.exception?.required).toBe(true);
    expect(hunk.approvalEligibility.eligible).toBe(false);
    expect((await bulkApprove(db, site.runId, { hunkIds: [hunk.id] })).approved).toEqual([]);
    expect((await loadStepContext(db, site.runId)).facts.some(f => f.id === site.factId)).toBe(false);
    expect((await getCallLimit(db, site.workspaceId)).used).toBe(0);
  });

  it("detects failures on the full crawl too and requires human confirmation for an existing approval", async () => {
    const hunkId = site.hunkIds[0]!;
    await reviewHunk(db, { runId: site.runId, hunkId, action: "approve" });
    expect((await publishPreconditions(db, site.runId)).ok).toBe(true);
    const report = await crawlSite(db, site.workspaceId, { fetcher: fixture(404), log: () => {} });
    expect(report.failed.some(f => f.url === site.site.urls.platform)).toBe(true);
    const { hunk } = await inspect();
    expect(hunk.exception?.required).toBe(true);
    expect((await publishPreconditions(db, site.runId)).ok).toBe(false);
    const approval = { runId: site.runId, hunkId, action: "approve" as const };
    await expect(reviewHunk(db, approval)).rejects.toMatchObject({ status: 409 });
    await reviewHunk(db, { ...approval, confirmation: {
      fingerprint: hunk.exception!.fingerprint, reason: "Owner confirmed the current terms."
    }});
    expect((await publishPreconditions(db, site.runId)).ok).toBe(true);
    await expect(recrawl(503)).rejects.toThrow();
    expect((await publishPreconditions(db, site.runId)).ok).toBe(false);
  });

  it("clears the failure only on a newer successful fetch and ignores late results", async () => {
    const original = await getSource();
    const previous = new Date(original.lastCrawledAt.getTime() - 3000);
    await recordFetchFailure(db, site.workspaceId, original.url, previous, 404);
    expect((await getSource()).latestFetchFailure).toBeNull();
    const before = await inspect();
    await expect(recrawl(404)).rejects.toThrow();
    await recrawl(200, `<html><head><title>Source</title></head><body><main><p>${before.record.evidenceSnippet}</p></main></body></html>`);
    expect((await getSource()).latestFetchFailure).toBeNull();
    expect((await inspect()).record.status).toBe("verified");
    const later = new Date(Date.now() + 5000);
    await recordFetchFailure(db, site.workspaceId, original.url, later, 404);
    await recrawl(200, "<p>Old delayed response.</p>");
    expect((await getSource()).latestFetchFailure?.status).toBe(404);
  });

  it("prevents sign-off and delivery on an unavailable target even when the saved hash still matches", async () => {
    const { runId, workspaceId, hunkIds } = site;
    await reviewHunk(db, { runId, hunkId: hunkIds[0]!, action: "approve" });
    const { detail } = await inspect();
    await recordFetchFailure(db, workspaceId, detail.page.url, new Date(), 404);
    const changed = await inspect();
    expect(changed.detail.page.snapshotChangedSinceRun).toBe(false);
    expect(changed.detail.page.latestFetchFailure?.status).toBe(404);
    expect(changed.detail.approval.bulkApprovableHunkIds).toEqual([]);
    await expect(reviewHunk(db, { runId, hunkId: hunkIds[0]!, action: "approve" })).rejects.toThrow("latest page scan failed");
    expect((await publishPreconditions(db, runId)).problems.join(" ")).toContain("latest page scan failed");
  });
});
