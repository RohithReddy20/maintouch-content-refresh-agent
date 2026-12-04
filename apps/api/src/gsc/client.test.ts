/**
 * Search Console API v3 client against an in-process fake implementing the real wire format
 * (Bearer auth, startRow/rowLimit pagination, Google JSON errors). No database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeGoogle, type FakeGoogle } from "../health/test-support.js";
import { GscApiError, gscApiBase, listSites, querySearchAnalytics, type GscApiRow } from "./client.js";

let google: FakeGoogle;
let token: string;
const PROPERTY = "sc-domain:client-test.invalid";

function rows(n: number): GscApiRow[] {
  return Array.from({ length: n }, (_, i) => ({
    keys: [`2026-11-${String(10 + (i % 7)).padStart(2, "0")}`, `https://client-test.invalid/blogs/p${i}`, `query ${i}`],
    clicks: i,
    impressions: 100 + i,
    ctr: i / (100 + i),
    position: 3 + i / 10,
  }));
}

beforeAll(async () => {
  google = await startFakeGoogle({
    sites: [
      { siteUrl: PROPERTY, permissionLevel: "siteOwner" },
      { siteUrl: "https://other.invalid/", permissionLevel: "siteUnverifiedUser" },
    ],
    rows: rows(8),
  });
  token = "ya29.client-test";
  google.state.accessTokens.add(token);
});

afterAll(async () => {
  await google.close();
});

describe("GSC API client", () => {
  it("lists sites with their permission level", async () => {
    expect(await listSites(token, { apiBase: google.apiBase })).toEqual([
      { siteUrl: PROPERTY, permissionLevel: "siteOwner" },
      { siteUrl: "https://other.invalid/", permissionLevel: "siteUnverifiedUser" },
    ]);
    expect(google.requests.at(-1)!.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("paginates searchanalytics.query with startRow until a short page", async () => {
    const before = google.requests.length;
    const out = await querySearchAnalytics(
      token,
      PROPERTY,
      { startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["date", "page", "query"], rowLimit: 3 },
      { apiBase: google.apiBase },
    );
    expect(out).toEqual(rows(8));
    const calls = google.requests.slice(before);
    expect(calls.map((c) => c.path)).toEqual(Array(3).fill(`/webmasters/v3/sites/${encodeURIComponent(PROPERTY)}/searchAnalytics/query`));
    expect(calls[0]!.path).toContain("sc-domain%3Aclient-test.invalid");
    expect(calls.map((c) => (JSON.parse(c.body) as { startRow: number }).startRow)).toEqual([0, 3, 6]);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      dimensions: ["date", "page", "query"],
      type: "web",
      dataState: "final",
      rowLimit: 3,
      startRow: 0,
    });
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  it("an exact multiple of the page size ends on an empty page", async () => {
    const before = google.requests.length;
    const out = await querySearchAnalytics(token, PROPERTY, { startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["date", "page", "query"], rowLimit: 4 }, { apiBase: google.apiBase });
    expect(out).toHaveLength(8);
    expect(google.requests.length - before).toBe(3);
  });

  it("retries 503s with backoff, then succeeds", async () => {
    google.state.failNextApiCalls = 2;
    const out = await listSites(token, { apiBase: google.apiBase, retryBaseMs: 1 });
    expect(out).toHaveLength(2);
    expect(google.state.failNextApiCalls).toBe(0);
  });

  it("surfaces Google JSON errors as GscApiError (401 not retryable, network errors retryable)", async () => {
    const err = await listSites("ya29.revoked", { apiBase: google.apiBase }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GscApiError);
    expect(err).toMatchObject({ status: 401, reason: "authError", retryable: false });
    expect(String((err as Error).message)).not.toContain("ya29.revoked");

    const forbidden = await querySearchAnalytics(token, "https://other.invalid/", { startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["page"] }, { apiBase: google.apiBase }).catch(
      (e: unknown) => e,
    );
    expect(forbidden).toMatchObject({ status: 403, reason: "forbidden" });

    const network = await listSites(token, { apiBase: "http://127.0.0.1:9/webmasters/v3", retries: 0 }).catch((e: unknown) => e);
    expect(network).toMatchObject({ status: 0, reason: "network", retryable: true });
  });

  it("resolves the base URL from options, then GSC_API_BASE, then Google", () => {
    const saved = process.env.GSC_API_BASE;
    delete process.env.GSC_API_BASE;
    expect(gscApiBase()).toBe("https://www.googleapis.com/webmasters/v3");
    process.env.GSC_API_BASE = "http://127.0.0.1:1/webmasters/v3/";
    expect(gscApiBase()).toBe("http://127.0.0.1:1/webmasters/v3");
    expect(gscApiBase("http://x/y")).toBe("http://x/y");
    if (saved === undefined) delete process.env.GSC_API_BASE;
    else process.env.GSC_API_BASE = saved;
  });
});
