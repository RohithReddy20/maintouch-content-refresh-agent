/**
 * Live GSC sync against an in-process fake Google (OAuth token endpoint + Search Console API, real wire format)
 * and the real local Postgres. Throwaway workspaces only. Endpoints are injected through function options here
 * (oauth.test.ts covers the env-variable path).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { gscMetrics, workspaces } from "../db/schema.js";
import { computeHealth } from "../health/monitor.js";
import { createTestWorkspace, startFakeGoogle, type FakeGoogle, type TestWorkspace } from "../health/test-support.js";
import { cleanupFixture } from "../refresh/test-fixtures.js";
import type { GscApiRow } from "./client.js";
import { buildAuthorizeUrl, GscError, handleOAuthCallback, type GoogleOAuthConfig } from "./oauth.js";
import { disconnectGsc, GSC_MODE_LABELS, gscStatus, setGscMode } from "./status.js";
import { aggregateWeekly, syncLiveGsc, weekStartOf } from "./sync.js";

const db = getDb();
const NOW = new Date("2026-12-04T12:00:00Z"); // Friday → window = weeks of Nov 16 and Nov 23 (3-day reporting lag)
let google: FakeGoogle;
let config: GoogleOAuthConfig;
let ws: TestWorkspace;
const created: string[] = [];

const day = (d: number) => new Date(Date.UTC(2026, 10, 16 + d)).toISOString().slice(0, 10); // d=0 → 2026-11-16
const opts = (extra: Record<string, unknown> = {}) => ({ now: NOW, config, api: { apiBase: google.apiBase, retryBaseMs: 1 }, weeks: 2, rowLimit: 7, ...extra });

function dataset(siteUrl: string, alphaBump = 0): GscApiRow[] {
  const host = new URL(siteUrl).host;
  const out: GscApiRow[] = [];
  for (let d = 0; d < 14; d++) {
    const impressions = 100 + 10 * d;
    const clicks = (d % 3) + (d === 2 ? alphaBump : 0);
    out.push({ keys: [day(d), `${siteUrl}/blogs/a`, "alpha"], clicks, impressions, ctr: clicks / impressions, position: 4 + d * 0.25 });
    out.push({ keys: [day(d), `${siteUrl}/blogs/b`, "beta"], clicks: 1, impressions: 50, ctr: 0.02, position: 12 });
  }
  // Same page under www + trailing slash (domain property) and the canonical URL: merged into one weekly row.
  out.push({ keys: [day(4), `https://www.${host}/blogs/a/`, "gamma"], clicks: 2, impressions: 20, ctr: 0.1, position: 7 });
  out.push({ keys: [day(4), `${siteUrl}/blogs/a`, "gamma"], clicks: 1, impressions: 10, ctr: 0.1, position: 9 });
  // A fragment URL (sitelink) maps to its page; a URL the crawler never saw is ignored.
  out.push({ keys: [day(9), `${siteUrl}/blogs/b#faq`, "beta faq"], clicks: 0, impressions: 30, ctr: 0, position: 18 });
  out.push({ keys: [day(2), `${siteUrl}/blogs/not-crawled`, "delta"], clicks: 5, impressions: 40, ctr: 0.125, position: 3 });
  return out;
}

async function liveRows(workspaceId: string) {
  return db
    .select()
    .from(gscMetrics)
    .where(and(eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, "live_oauth")))
    .orderBy(gscMetrics.url, gscMetrics.query, gscMetrics.date);
}

async function connect(target: TestWorkspace) {
  await handleOAuthCallback(db, { code: google.issueCode(), state: buildAuthorizeUrl(target.workspaceId, { now: NOW, config }).state }, { now: NOW, config, api: { apiBase: google.apiBase } });
}

beforeAll(async () => {
  google = await startFakeGoogle();
  config = {
    clientId: google.state.clientId,
    clientSecret: google.state.clientSecret,
    redirectUri: google.state.redirectUri,
    authUrl: google.authUrl,
    tokenUrl: google.tokenUrl,
  };
  ws = await createTestWorkspace(db, { pages: [{ path: "/blogs/a" }, { path: "/blogs/b" }, { path: "/blogs/c" }] });
  created.push(ws.workspaceId);
  google.state.sites = [{ siteUrl: `sc-domain:${new URL(ws.siteUrl).hostname}`, permissionLevel: "siteOwner" }];
  google.state.rows = dataset(ws.siteUrl);
  // A fixture_replay row that a live sync must never touch.
  await db.insert(gscMetrics).values({
    workspaceId: ws.workspaceId,
    pageId: ws.pageIds["/blogs/c"]!,
    url: ws.urlOf("/blogs/c"),
    query: "fixture query",
    date: "2026-11-16",
    clicks: 9,
    impressions: 90,
    ctr: 0.1,
    position: 9,
    source: "fixture_replay",
  });
  await connect(ws);
});

afterAll(async () => {
  for (const id of created) await cleanupFixture(db, id);
  await google.close();
  await closeDb();
});

describe("weekly aggregation (pure)", () => {
  it("buckets days into Monday weeks and drops rows outside the window or for unknown pages", () => {
    expect(weekStartOf("2026-11-16")).toBe("2026-11-16");
    expect(weekStartOf("2026-11-22")).toBe("2026-11-16");
    expect(weekStartOf("2026-11-23")).toBe("2026-11-23");
    const known = new Map([["https://x.invalid/p", { id: "p1", url: "https://x.invalid/p" }]]);
    const { weekly, ignoredRows, ignoredUrls } = aggregateWeekly(
      [
        { keys: ["2026-11-16", "https://x.invalid/p", "q"], clicks: 1, impressions: 10, ctr: 0.1, position: 2 },
        { keys: ["2026-11-17", "https://x.invalid/p/", "q"], clicks: 3, impressions: 30, ctr: 0.1, position: 6 },
        { keys: ["2026-11-09", "https://x.invalid/p", "q"], clicks: 7, impressions: 70, ctr: 0.1, position: 1 },
        { keys: ["2026-11-17", "https://x.invalid/other", "q"], clicks: 1, impressions: 1, ctr: 1, position: 1 },
      ],
      known,
      new Set(["2026-11-16"]),
    );
    expect(weekly).toEqual([{ pageId: "p1", url: "https://x.invalid/p", query: "q", week: "2026-11-16", clicks: 4, impressions: 40, ctr: 0.1, position: 5 }]);
    expect(ignoredRows).toBe(1);
    expect(ignoredUrls).toEqual(["https://x.invalid/other"]);
  });
});

describe("syncLiveGsc against the fake Search Console API", () => {
  it("paginates, aggregates daily rows into weekly live_oauth rows for known pages and sets gsc_last_sync_at", async () => {
    const before = google.requests.length;
    const result = await syncLiveGsc(db, ws.workspaceId, opts());
    expect(result).toMatchObject({
      rows: 6,
      pages: 2,
      weeks: 2,
      apiRows: 32,
      ignoredRows: 1,
      ignoredUrls: [ws.urlOf("/blogs/not-crawled")],
      propertyUrl: `sc-domain:${new URL(ws.siteUrl).hostname}`,
      startDate: "2026-11-16",
      endDate: "2026-11-29",
      syncedAt: NOW.toISOString(),
    });

    const queries = google.requests.slice(before).filter((r) => r.path.endsWith("/searchAnalytics/query"));
    expect(queries.map((q) => (JSON.parse(q.body) as { startRow: number }).startRow)).toEqual([0, 7, 14, 21, 28]);
    expect(JSON.parse(queries[0]!.body)).toMatchObject({ startDate: "2026-11-16", endDate: "2026-11-29", dimensions: ["date", "page", "query"], rowLimit: 7, dataState: "final" });

    const rows = await liveRows(ws.workspaceId);
    expect(rows.map((r) => `${r.url.replace(ws.siteUrl, "")}|${r.query}|${r.date}`)).toEqual([
      "/blogs/a|alpha|2026-11-16",
      "/blogs/a|alpha|2026-11-23",
      "/blogs/a|gamma|2026-11-16",
      "/blogs/b|beta|2026-11-16",
      "/blogs/b|beta|2026-11-23",
      "/blogs/b|beta faq|2026-11-23",
    ]);
    const week1 = [0, 1, 2, 3, 4, 5, 6];
    const impr = week1.reduce((s, d) => s + 100 + 10 * d, 0);
    const clicks = week1.reduce((s, d) => s + (d % 3), 0);
    const pos = week1.reduce((s, d) => s + (4 + d * 0.25) * (100 + 10 * d), 0) / impr;
    const alpha1 = rows.find((r) => r.query === "alpha" && r.date === "2026-11-16")!;
    expect(alpha1).toMatchObject({ pageId: ws.pageIds["/blogs/a"], clicks, impressions: impr, source: "live_oauth" });
    expect(alpha1.ctr).toBeCloseTo(clicks / impr, 5);
    expect(alpha1.position).toBeCloseTo(pos, 2);
    const gamma = rows.find((r) => r.query === "gamma")!;
    expect(gamma).toMatchObject({ clicks: 3, impressions: 30, url: ws.urlOf("/blogs/a") });
    expect(gamma.position).toBeCloseTo((7 * 20 + 9 * 10) / 30, 2);
    expect(rows.some((r) => r.query === "delta")).toBe(false);

    const [w] = await db.select().from(workspaces).where(eq(workspaces.id, ws.workspaceId));
    expect(w!.gscLastSyncAt!.toISOString()).toBe(NOW.toISOString());
    expect(w!.gscLastError).toBeNull();
    const status = await gscStatus(db, ws.workspaceId);
    expect(status.rowsBySource).toEqual({ fixture_replay: 1, live_oauth: 6 });
    expect(status.latestWeekBySource.live_oauth).toBe("2026-11-23");
  });

  it("re-sync is an idempotent upsert that picks up revised numbers and never touches fixture rows", async () => {
    google.state.rows = dataset(ws.siteUrl, 5);
    // Default window: 16 complete weeks.
    const result = await syncLiveGsc(db, ws.workspaceId, opts({ weeks: undefined }));
    expect(result).toMatchObject({ rows: 6, startDate: "2026-08-10", endDate: "2026-11-29" });
    const rows = await liveRows(ws.workspaceId);
    expect(rows).toHaveLength(6);
    const alpha1 = rows.find((r) => r.query === "alpha" && r.date === "2026-11-16")!;
    expect(alpha1.clicks).toBe(6 + 5);
    const fixture = await db.select().from(gscMetrics).where(and(eq(gscMetrics.workspaceId, ws.workspaceId), eq(gscMetrics.source, "fixture_replay")));
    expect(fixture).toHaveLength(1);
    expect(fixture[0]).toMatchObject({ query: "fixture query", clicks: 9 });
  });

  it("never carries missing rows forward, preserves the earlier data and refuses a truncated response", async () => {
    google.state.rows = dataset(ws.siteUrl);
    await expect(syncLiveGsc(db, ws.workspaceId, opts({ api: { apiBase: google.apiBase, maxRows: 7 } })))
      .rejects.toThrow("row limit");
    expect((await gscStatus(db, ws.workspaceId)).rowsBySource.live_oauth).toBe(6);
    google.state.rows = google.state.rows.filter(row => row.keys[2] !== "alpha");
    await syncLiveGsc(db, ws.workspaceId, opts());
    expect((await gscStatus(db, ws.workspaceId)).rowsBySource).toEqual({ fixture_replay: 1, live_oauth: 4 });
    expect(await liveRows(ws.workspaceId)).toHaveLength(6);
    google.state.rows = dataset(ws.siteUrl);
    await syncLiveGsc(db, ws.workspaceId, opts());
  });

  it("mode toggle fixture_replay ↔ live_oauth is reflected in gscStatus and health", async () => {
    let status = await gscStatus(db, ws.workspaceId);
    expect(status).toMatchObject({ mode: "fixture_replay", label: GSC_MODE_LABELS.fixture_replay, connected: true, lastSyncAt: NOW.toISOString() });
    expect(status.label).toBe("Fixture Replay");

    status = await setGscMode(db, ws.workspaceId, "live_oauth");
    expect(status).toMatchObject({ mode: "live_oauth", label: "Live GSC OAuth", connected: true, needsReconnect: false });
    const healthy = await computeHealth(db, ws.workspaceId, { now: NOW });
    expect(healthy.alerts.filter((a) => a.kind.startsWith("gsc_"))).toEqual([]);

    // Data a week + a day old → gsc_sync_stale warning.
    const later = new Date(NOW.getTime() + 8 * 86_400_000);
    const stale = await computeHealth(db, ws.workspaceId, { now: later });
    expect(stale.alerts.find((a) => a.kind === "gsc_sync_stale")).toMatchObject({ severity: "warning", id: `gsc_sync_stale:${ws.workspaceId}` });

    status = await setGscMode(db, ws.workspaceId, "fixture_replay");
    expect(status.label).toBe("Fixture Replay");
    const fixture = await computeHealth(db, ws.workspaceId, { now: later });
    expect(fixture.alerts.some((a) => a.kind === "gsc_sync_stale")).toBe(false);
    expect(fixture.alerts.find((a) => a.kind === "gsc_fixture_mode")!.recommendation).toContain("switch the data source to Live GSC OAuth");
    await setGscMode(db, ws.workspaceId, "live_oauth");
  });

  it("a 401 from the API (access token revoked early) forces one token refresh and retries", async () => {
    // The stored access token is still "valid" by its expiry, but Google no longer accepts it.
    google.state.accessTokens.clear();
    const before = google.requests.length;
    const result = await syncLiveGsc(db, ws.workspaceId, opts());
    expect(result.rows).toBe(6);
    const calls = google.requests.slice(before);
    expect(calls.filter((c) => c.path === "/token").map((c) => new URLSearchParams(c.body).get("grant_type"))).toEqual(["refresh_token"]);
    expect(calls.filter((c) => c.path.endsWith("/searchAnalytics/query") && c.headers.authorization)).not.toHaveLength(0);
  });

  it("losing access to the property → unauthorized recorded → critical gsc_token_expired; a good sync clears it", async () => {
    const property = google.state.sites[0]!.siteUrl;
    google.state.sites = [{ siteUrl: property, permissionLevel: "siteUnverifiedUser" }];
    const err = await syncLiveGsc(db, ws.workspaceId, opts()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GscError);
    expect(err).toMatchObject({ code: "unauthorized", status: 403 });
    const [w] = await db.select().from(workspaces).where(eq(workspaces.id, ws.workspaceId));
    expect(w!.gscLastError).toMatch(/^unauthorized: .*403/);
    const health = await computeHealth(db, ws.workspaceId, { now: NOW });
    expect(health.status).toBe("critical");
    expect(health.alerts.find((a) => a.kind === "gsc_token_expired")).toMatchObject({ severity: "critical" });

    google.state.sites = [{ siteUrl: property, permissionLevel: "siteOwner" }];
    await syncLiveGsc(db, ws.workspaceId, opts());
    const healed = await computeHealth(db, ws.workspaceId, { now: NOW });
    expect(healed.alerts.filter((a) => a.kind.startsWith("gsc_"))).toEqual([]);
  });

  it("no matching property → sync refuses with no_property and health shows gsc_sync_stale", async () => {
    const other = await createTestWorkspace(db, { pages: [{ path: "/blogs/x" }] });
    created.push(other.workspaceId);
    await connect(other); // google.state.sites only lists the first workspace's property
    await setGscMode(db, other.workspaceId, "live_oauth");
    await expect(syncLiveGsc(db, other.workspaceId, opts())).rejects.toMatchObject({ code: "no_property", retryable: false });
    const health = await computeHealth(db, other.workspaceId, { now: NOW });
    const alert = health.alerts.find((a) => a.kind === "gsc_sync_stale")!;
    expect(alert.severity).toBe("warning");
    expect(alert.detail).toContain("No Search Console property is selected");
    expect(alert.detail).toContain("no_property");
    expect(await liveRows(other.workspaceId)).toHaveLength(0);
  });
});

it("disconnect keeps historical rows inactive and prevents delayed results from entering a later connection", async () => {
  const site = await createTestWorkspace(db, { pages: [{ path: "/blogs/a" }] });
  const id = site.workspaceId;
  created.push(id);
  google.state.sites = [{ siteUrl: `sc-domain:${new URL(site.siteUrl).hostname}`, permissionLevel: "siteOwner" }];
  google.state.rows = dataset(site.siteUrl);
  await connect(site);
  await setGscMode(db, id, "live_oauth");
  await syncLiveGsc(db, id, opts());
  const original = await liveRows(id);
  expect(original.length).toBeGreaterThan(0);
  const version = (await gscStatus(db, id)).connectionVersion;
  let changed = false;
  const delayed: typeof fetch = async (url, init) => {
    const result = await fetch(url, init);
    if (!changed) {
      changed = true;
      const disconnected = await disconnectGsc(db, id, version);
      expect(disconnected).toMatchObject({ connected: false, currentBatch: false, retainedLiveRows: original.length,
        mode: "live_oauth", rowsBySource: { live_oauth: 0 } });
      const state = buildAuthorizeUrl(id, { now: NOW, config, connectionVersion: disconnected.connectionVersion }).state;
      await handleOAuthCallback(db, { code: google.issueCode(), state }, { now: NOW, config, api: { apiBase: google.apiBase } });
    }
    return result;
  };
  await expect(syncLiveGsc(db, id, { ...opts(), fetch: delayed })).rejects.toMatchObject({ code: "connection_changed" });
  expect(await liveRows(id)).toEqual(original);
  const requests = google.requests.length;
  await expect(syncLiveGsc(db, id, { ...opts(), expectedVersion: version })).rejects.toMatchObject({ code: "connection_changed" });
  expect(google.requests).toHaveLength(requests);
  expect(await gscStatus(db, id)).toMatchObject({ connected: true, currentBatch: false, rowsBySource: { live_oauth: 0 } });
});
