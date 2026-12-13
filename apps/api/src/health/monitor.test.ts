/**
 * computeHealth against the real local Postgres. Throwaway workspaces only (cleaned up in afterAll).
 */
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { gscMetrics, refreshRuns, workspaces } from "../db/schema.js";
import { setGscMode } from "../gsc/status.js";
import { cleanupFixture } from "../refresh/test-fixtures.js";
import { computeHealth, HEALTH_THRESHOLDS, WorkspaceNotFoundError } from "./monitor.js";
import { SUPERSEDED_RUN_ERROR } from "./site-findings.js";
import { createTestWorkspace, type TestPageInput, type TestWorkspace } from "./test-support.js";

const db = getDb();
const created: string[] = [];
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

/** Realistic, topically distinct blog titles (no cannibalization between them). */
const DISTINCT_PAGES: TestPageInput[] = [
  { path: "/blogs/email-marketing-basics", title: "Email Marketing Basics for B2B Teams" },
  { path: "/blogs/meta-descriptions", title: "How to Write Meta Descriptions That Get Clicks" },
  { path: "/blogs/internal-linking", title: "Internal Linking Strategy for Large Sites" },
];

async function workspace(pages: TestPageInput[] = DISTINCT_PAGES, extra: Partial<typeof workspaces.$inferInsert> = {}): Promise<TestWorkspace> {
  const ws = await createTestWorkspace(db, { pages, workspace: extra });
  created.push(ws.workspaceId);
  return ws;
}

async function insertRun(ws: TestWorkspace, path: string, values: Partial<typeof refreshRuns.$inferInsert>) {
  const [row] = await db
    .insert(refreshRuns)
    .values({ workspaceId: ws.workspaceId, pageId: ws.pageIds[path]!, trigger: "manual", state: "failed", ...values })
    .returning({ id: refreshRuns.id });
  return row!.id;
}

afterAll(async () => {
  for (const id of created) await cleanupFixture(db, id);
  await closeDb();
});

it("reports incomplete coverage even for a scan that finished today", async () => {
  const ws = await workspace(DISTINCT_PAGES, { lastCrawlAt: new Date(), crawlCoverage: {
    startedAt: new Date().toISOString(), discovered: 4, stored: 1, failed: 1, blocked: 1, omitted: 1, issues: [],
  } });
  const report = await computeHealth(db, ws.workspaceId);
  expect(report.alerts.find(a => a.kind === "crawl_stale")).toMatchObject({
    title: "Latest crawl has gaps", evidence: { older: 2, coverage: { failed: 1 } },
  });
});

describe("computeHealth", () => {
  it("a freshly crawled workspace with no failures is ok (fixture mode is info only)", async () => {
    const ws = await workspace();
    const report = await computeHealth(db, ws.workspaceId, { deadLetters: async () => [{ queue: "refresh-run", count: 0 }] });
    expect(report.status).toBe("ok");
    expect(report.alerts.map((a) => [a.id, a.severity])).toEqual([[`gsc_fixture_mode:${ws.workspaceId}`, "info"]]);
    expect(report.alerts[0]!.title).toBe("No search traffic data in use");
    expect(report.alerts[0]!.detail).toContain("has no metrics");
    expect(report.crawl.stale).toBe(false);
    expect(report.runs).toEqual({ failedLast7d: 0, byState: {} });
    expect(report.siteFindings).toEqual({ offerCopy: null, cannibalizationClusters: [] });
    expect(report.errors).toEqual([]);
    expect(report.gsc).toMatchObject({ mode: "fixture_replay", label: "Fixture Replay", connected: false });
  });

  it("labels fixture traffic synthetic when this website has recorded rows", async () => {
    const ws = await workspace();
    const path = DISTINCT_PAGES[0]!.path;
    await db.insert(gscMetrics).values({
      workspaceId: ws.workspaceId, pageId: ws.pageIds[path]!, url: ws.siteUrl + path, query: "example query",
      date: "2026-11-02", clicks: 2, impressions: 100, ctr: 0.02, position: 5, source: "fixture_replay",
    });
    const alert = (await computeHealth(db, ws.workspaceId)).alerts.find((a) => a.kind === "gsc_fixture_mode");
    expect(alert?.title).toMatch(/Fixture Replay.*synthetic/);
    expect(alert?.detail).toContain("1 recorded fixture");
  });

  it("unknown workspace → WorkspaceNotFoundError (404)", async () => {
    await expect(computeHealth(db, crypto.randomUUID())).rejects.toBeInstanceOf(WorkspaceNotFoundError);
  });

  it("stale crawl: newest page crawl older than 7 days → warning; a recent workspace crawl overrides; no pages → never crawled", async () => {
    const ws = await workspace(DISTINCT_PAGES.map((p) => ({ ...p, lastCrawledAt: daysAgo(10) })));
    const stale = await computeHealth(db, ws.workspaceId);
    expect(stale.status).toBe("degraded");
    const alert = stale.alerts.find((a) => a.kind === "crawl_stale")!;
    expect(alert).toMatchObject({ id: `crawl_stale:${ws.workspaceId}`, severity: "warning", title: "Last crawl was 10 days ago" });
    expect(alert.evidence).toMatchObject({ ageDays: 10, pages: 3, thresholdDays: HEALTH_THRESHOLDS.crawlStaleDays });
    expect(stale.crawl).toMatchObject({ ageDays: 10, stale: true });

    await db.update(workspaces).set({ lastCrawlAt: daysAgo(1) }).where(eq(workspaces.id, ws.workspaceId));
    const fresh = await computeHealth(db, ws.workspaceId);
    expect(fresh.alerts.some((a) => a.kind === "crawl_stale")).toBe(false);
    expect(fresh.crawl).toMatchObject({ ageDays: 1, stale: false });

    const empty = await workspace([]);
    const never = await computeHealth(db, empty.workspaceId);
    expect(never.alerts.find((a) => a.kind === "crawl_stale")!.title).toBe("Site has never been crawled");
    expect(never.crawl).toEqual({ lastCrawlAt: null, ageDays: null, stale: true });
  });

  it("failed runs in the last 7 days: manual → warning, scheduled → critical; superseded and older failures ignored", async () => {
    const ws = await workspace();
    const [a, b, c] = DISTINCT_PAGES.map((p) => p.path) as [string, string, string];
    await insertRun(ws, a, { error: "stale snapshot: page changed since crawl", completedAt: daysAgo(2) });
    const scheduled = await insertRun(ws, b, { trigger: "schedule", error: "judge: provider timeout after 3 attempts", completedAt: daysAgo(1) });
    await insertRun(ws, c, { trigger: "m1_eval", error: SUPERSEDED_RUN_ERROR, completedAt: daysAgo(1) });
    await insertRun(ws, c, { error: "old failure", completedAt: daysAgo(9) });
    await insertRun(ws, c, { state: "awaiting_approval" });

    const report = await computeHealth(db, ws.workspaceId);
    expect(report.status).toBe("critical");
    expect(report.runs).toEqual({ failedLast7d: 2, byState: { failed: 4, awaiting_approval: 1 } });
    const runAlerts = report.alerts.filter((a) => a.kind === "runs_failed");
    expect(runAlerts.map((r) => [r.id, r.severity])).toEqual([
      [`runs_failed:schedule:${ws.workspaceId}`, "critical"],
      [`runs_failed:${ws.workspaceId}`, "warning"],
    ]);
    expect(runAlerts[0]!.title).toBe("1 scheduled refresh run failed in the last 7 days");
    expect(runAlerts[0]!.detail).toBe(`${b}: judge: provider timeout after 3 attempts`);
    expect(runAlerts[0]!.evidence).toMatchObject({ total: 1, failures: [{ runId: scheduled, trigger: "schedule", url: ws.urlOf(b) }] });
    expect(runAlerts[1]!.detail).toContain("stale snapshot");
    expect(JSON.stringify(report.alerts)).not.toContain("old failure");
    expect(report.alerts[0]!.id).toBe(`runs_failed:schedule:${ws.workspaceId}`);
  });

  it("dead letters come from the injected callback; a failing callback is a warning, never a crash", async () => {
    const ws = await workspace();
    const report = await computeHealth(db, ws.workspaceId, {
      deadLetters: async () => [
        { queue: "refresh-run", count: 2, lastError: "publish: CMS returned 500" },
        { queue: "gsc-sync", count: 0 },
      ],
    });
    expect(report.status).toBe("degraded");
    const dl = report.alerts.filter((a) => a.kind === "jobs_dead_lettered");
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({
      id: `jobs_dead_lettered:${ws.workspaceId}:refresh-run`,
      severity: "warning",
      title: "2 jobs dead-lettered from refresh-run",
      evidence: { queue: "refresh-run", count: 2, lastError: "publish: CMS returned 500" },
    });

    const broken = await computeHealth(db, ws.workspaceId, {
      deadLetters: async () => {
        throw new Error("pg-boss not started");
      },
    });
    expect(broken.errors).toEqual(["dead-letter check failed: pg-boss not started"]);
    expect(broken.alerts.find((a) => a.kind === "jobs_dead_lettered")).toMatchObject({ id: `jobs_dead_lettered:${ws.workspaceId}:check`, severity: "warning" });
  });

  it("live mode without a token is critical and sorts first; status is the worst severity", async () => {
    const ws = await workspace(DISTINCT_PAGES.map((p) => ({ ...p, lastCrawledAt: daysAgo(12) })));
    await setGscMode(db, ws.workspaceId, "live_oauth");
    await insertRun(ws, DISTINCT_PAGES[0]!.path, { trigger: "schedule", error: "draft failed", completedAt: daysAgo(1) });
    await insertRun(ws, DISTINCT_PAGES[1]!.path, { error: "draft failed", completedAt: daysAgo(1) });
    const report = await computeHealth(db, ws.workspaceId, { deadLetters: async () => [{ queue: "gsc-sync", count: 1 }] });
    expect(report.status).toBe("critical");
    expect(report.alerts.map((a) => `${a.severity}:${a.kind}`)).toEqual([
      "critical:gsc_token_missing",
      "critical:runs_failed",
      "warning:runs_failed",
      "warning:jobs_dead_lettered",
      "warning:crawl_stale",
    ]);
    expect(report.alerts[0]!.title).toContain("Live GSC OAuth");
  });

  it("surfaces the offer-copy contradiction and cannibalization clusters as warnings with stable ids", async () => {
    const ws = await workspace(
      [
        { path: "/pricing", pageType: "pricing", locked: true, title: "Pricing", markdown: "# Pricing\n\n## Pro\n\n$99/month\n\nPro comes with a 5-day free trial." },
        { path: "/blogs/schema-ai-search", title: "Schema Markup for AI Search (December 2026)", markdown: "# Schema\n\nAcme's free tier tracks 25 projects for a full year." },
        { path: "/blogs/schema-ai-search-guide", title: "Schema Markup for AI Search: A Practical Guide | Acme", markdown: "# Guide\n\nUse JSON-LD." },
        { path: "/blogs/email-marketing-basics", title: "Email Marketing Basics for B2B Teams", markdown: "# Email\n\nAcme has a free plan for one full year." },
      ],
      { name: "Acme" },
    );
    const first = await computeHealth(db, ws.workspaceId);
    const second = await computeHealth(db, ws.workspaceId);
    const ids = (r: typeof first) => r.alerts.map((a) => a.id);
    expect(ids(second)).toEqual(ids(first));

    const warnings = first.alerts.filter((a) => a.severity === "warning").map((a) => a.kind);
    expect(warnings).toEqual(["offer_copy_contradiction", "cannibalization_cluster"]);
    expect(first.status).toBe("degraded");

    const offer = first.alerts.find((a) => a.kind === "offer_copy_contradiction")!;
    expect(offer.id).toBe(`offer_copy_contradiction:${ws.workspaceId}`);
    expect(offer.title).toBe("Offer copy on 2 of 3 blog posts needs checking against /pricing");
    expect(offer.evidence).toMatchObject({ affectedUrls: [ws.urlOf("/blogs/email-marketing-basics"), ws.urlOf("/blogs/schema-ai-search")], routeTo: "pricing_owner" });
    expect(offer.recommendation).toBe(first.siteFindings.offerCopy!.recommendation);

    const cluster = first.alerts.find((a) => a.kind === "cannibalization_cluster")!;
    expect(cluster.id).toBe(first.siteFindings.cannibalizationClusters[0]!.id);
    expect(cluster.id).toMatch(/^cannibalization_cluster:[0-9a-f]{12}$/);
    expect(cluster.title).toBe('2 pages have overlapping wording for "schema markup for ai search"');
    expect(cluster.evidence.urls).toEqual([ws.urlOf("/blogs/schema-ai-search"), ws.urlOf("/blogs/schema-ai-search-guide")]);
  });

  it(
    "stays fast on a 240-page workspace",
    async () => {
      const topics = ["schema", "email", "pricing", "backlinks", "sitemaps", "crawl", "local", "video", "voice", "images", "links", "speed"];
      const pages: TestPageInput[] = [{ path: "/pricing", pageType: "pricing", locked: true, markdown: "# Pricing\n\n$99/month. Pro comes with a 5-day free trial." }];
      for (let i = 0; i < 239; i++) {
        pages.push({
          path: `/blogs/post-${i}`,
          title: `${topics[i % topics.length]} playbook part ${i} ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 7) % 26))}`,
          markdown: `# Post ${i}\n\n## Overview\n\n${"Search engines reward pages that answer the question directly. ".repeat(40)}\n\n## Offer\n\n${i % 3 === 0 ? "Acme's free tier tracks 35 prompts for a full year." : "Profound offers a 7-day free trial."}`,
        });
      }
      const ws = await workspace(pages, { name: "Acme" });
      await computeHealth(db, ws.workspaceId); // warm-up (connection pool, JIT)
      const t0 = performance.now();
      const report = await computeHealth(db, ws.workspaceId);
      const ms = performance.now() - t0;
      expect(report.siteFindings.offerCopy!.scannedPages).toBe(239);
      expect(report.siteFindings.offerCopy!.affectedPages).toBe(80);
      expect(ms).toBeLessThan(1500);
    },
    60_000,
  );
});
