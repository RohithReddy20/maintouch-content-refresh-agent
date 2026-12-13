/**
 * Google OAuth2 for Search Console against an in-process fake Google (real wire format) and the real local Postgres.
 * Throwaway workspaces only (cleanupFixture in afterAll). Endpoints are injected through the real env variables
 * (GOOGLE_OAUTH_TOKEN_URL, GOOGLE_OAUTH_AUTH_URL, GSC_API_BASE) — no test branches in production code.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { workspaces } from "../db/schema.js";
import { computeHealth } from "../health/monitor.js";
import { createTestWorkspace, startFakeGoogle, type FakeGoogle, type TestWorkspace } from "../health/test-support.js";
import { decryptSecret } from "../lib/crypto.js";
import { cleanupFixture } from "../refresh/test-fixtures.js";
import {
  buildAuthorizeUrl,
  GSC_SCOPE,
  GscAuthError,
  getValidAccessToken,
  gscOAuthConfigured,
  handleOAuthCallback,
  pickGscProperty,
  STATE_TTL_MS,
  verifyOAuthState,
} from "./oauth.js";
import { disconnectGsc, setGscMode } from "./status.js";

const db = getDb();
let google: FakeGoogle;
const created: string[] = [];
const ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "GOOGLE_OAUTH_AUTH_URL", "GOOGLE_OAUTH_TOKEN_URL", "GSC_API_BASE"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

async function workspace(): Promise<TestWorkspace> {
  const ws = await createTestWorkspace(db, { pages: [{ path: "/blogs/a" }] });
  created.push(ws.workspaceId);
  google.state.sites = [
    { siteUrl: `sc-domain:${new URL(ws.siteUrl).hostname}`, permissionLevel: "siteOwner" },
    { siteUrl: "https://unrelated.example/", permissionLevel: "siteFullUser" },
  ];
  return ws;
}

async function row(workspaceId: string) {
  const [r] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  return r!;
}

beforeAll(async () => {
  google = await startFakeGoogle();
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.GOOGLE_CLIENT_ID = google.state.clientId;
  process.env.GOOGLE_CLIENT_SECRET = google.state.clientSecret;
  process.env.GOOGLE_REDIRECT_URI = google.state.redirectUri;
  process.env.GOOGLE_OAUTH_AUTH_URL = google.authUrl;
  process.env.GOOGLE_OAUTH_TOKEN_URL = google.tokenUrl;
  process.env.GSC_API_BASE = google.apiBase;
});

afterAll(async () => {
  for (const id of created) await cleanupFixture(db, id);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await google.close();
  await closeDb();
});

describe("authorize URL + signed state", () => {
  it("builds a Google consent URL for offline Search Console access with a signed, expiring state", () => {
    expect(gscOAuthConfigured()).toBe(true);
    const wsId = crypto.randomUUID();
    const now = new Date("2026-12-04T10:00:00Z");
    const { url, state } = buildAuthorizeUrl(wsId, { now });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe(google.authUrl);
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: google.state.clientId,
      redirect_uri: google.state.redirectUri,
      response_type: "code",
      scope: GSC_SCOPE,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
    });
    const verified = verifyOAuthState(state, { now: new Date(now.getTime() + 60_000) });
    expect(verified.workspaceId).toBe(wsId);
    expect(verified.expiresAt.getTime()).toBe(now.getTime() + STATE_TTL_MS);
    // Two authorize URLs for the same workspace carry different nonces.
    expect(buildAuthorizeUrl(wsId, { now }).state).not.toBe(state);
  });

  it("rejects a tampered state, a forged signature and an expired state", async () => {
    const ws = await workspace();
    const now = new Date();
    const { state } = buildAuthorizeUrl(ws.workspaceId, { now });
    const [payload, sig] = state.split(".") as [string, string];

    // Swap the workspace id inside the payload, keep the old signature.
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), w: crypto.randomUUID() }),
    ).toString("base64url");
    const code = google.issueCode();
    await expect(handleOAuthCallback(db, { code, state: `${forgedPayload}.${sig}` })).rejects.toMatchObject({
      name: "GscAuthError",
      code: "invalid_state",
    });
    await expect(handleOAuthCallback(db, { code, state: `${payload}.${sig.slice(0, -2)}xx` })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(handleOAuthCallback(db, { code, state: "garbage" })).rejects.toBeInstanceOf(GscAuthError);
    await expect(
      handleOAuthCallback(db, { code, state }, { now: new Date(now.getTime() + STATE_TTL_MS + 1000) }),
    ).rejects.toMatchObject({ code: "state_expired" });

    // None of the rejected callbacks reached Google or stored anything.
    expect(google.requests.filter((r) => r.path === "/token" && new URLSearchParams(r.body).get("code") === code)).toHaveLength(0);
    expect((await row(ws.workspaceId)).gscRefreshTokenEnc).toBeNull();
  });
});

describe("callback → encrypted token storage → refresh", () => {
  it("exchanges the code (form-encoded POST), stores tokens encrypted and picks the matching property", async () => {
    const ws = await workspace();
    const now = new Date();
    const { state } = buildAuthorizeUrl(ws.workspaceId, { now });
    const code = google.issueCode("1//refresh-callback-test");
    const before = google.requests.length;

    const result = await handleOAuthCallback(db, { code, state }, { now });
    expect(result).toEqual({ workspaceId: ws.workspaceId, propertyUrl: `sc-domain:${new URL(ws.siteUrl).hostname}` });

    const tokenCall = google.requests.slice(before).find((r) => r.path === "/token")!;
    expect(tokenCall.method).toBe("POST");
    expect(tokenCall.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(tokenCall.body))).toEqual({
      grant_type: "authorization_code",
      code,
      redirect_uri: google.state.redirectUri,
      client_id: google.state.clientId,
      client_secret: google.state.clientSecret,
    });
    const sitesCall = google.requests.slice(before).find((r) => r.path === "/webmasters/v3/sites")!;
    expect(sitesCall.headers.authorization).toMatch(/^Bearer ya29\.fake-access-\d+$/);

    const r = await row(ws.workspaceId);
    // Ciphertext at rest, never the plaintext token.
    expect(r.gscRefreshTokenEnc).toMatch(/^v1:/);
    expect(r.gscAccessTokenEnc).toMatch(/^v1:/);
    expect(r.gscRefreshTokenEnc).not.toContain("1//refresh-callback-test");
    expect(decryptSecret(r.gscRefreshTokenEnc!)).toBe("1//refresh-callback-test");
    const access = decryptSecret(r.gscAccessTokenEnc!);
    expect(google.state.accessTokens.has(access)).toBe(true);
    expect(r.gscTokenExpiresAt!.getTime()).toBe(now.getTime() + google.state.accessTokenTtlSeconds * 1000);
    expect(r.gscLastError).toBeNull();

    // Still valid → returned from storage without calling Google.
    const calls = google.requests.length;
    expect(await getValidAccessToken(db, ws.workspaceId, { now })).toBe(access);
    expect(google.requests.length).toBe(calls);

    // Once connected, the old state is rejected locally. A current state with a used code still reaches Google.
    await expect(handleOAuthCallback(db, { code, state }, { now })).rejects.toMatchObject({ code: "connection_changed" });
    expect(google.requests.length).toBe(calls);
    const current = buildAuthorizeUrl(ws.workspaceId, { now, connectionVersion: r.gscConnectionVersion });
    await expect(handleOAuthCallback(db, { code, state: current.state }, { now })).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await row(ws.workspaceId)).gscLastError).toBeNull();
  });

  it.each(["consent", "refresh", "failure"])("disconnect wins against late %s and stale consent links", async kind => {
    const { workspaceId } = await workspace();
    await handleOAuthCallback(db, { code: google.issueCode(), state: buildAuthorizeUrl(workspaceId).state });
    const version = (await row(workspaceId)).gscConnectionVersion;
    const pending = buildAuthorizeUrl(workspaceId, { connectionVersion: version });
    const delayed: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (String(url) === google.tokenUrl) {
        await disconnectGsc(db, workspaceId, version);
        if (kind === "failure") return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return response;
    };
    const request = kind === "consent"
      ? handleOAuthCallback(db, { code: google.issueCode(), state: pending.state }, { fetch: delayed })
      : getValidAccessToken(db, workspaceId, { forceRefresh: true, fetch: delayed });
    await expect(request).rejects.toMatchObject({ code: "connection_changed", status: 409 });
    const requests = google.requests.length;
    await expect(handleOAuthCallback(db, { code: google.issueCode(), state: pending.state })).rejects.toMatchObject({ code: "connection_changed" });
    expect(google.requests).toHaveLength(requests);
    expect(await row(workspaceId)).toMatchObject({
      gscAccessTokenEnc: null, gscRefreshTokenEnc: null, gscLastSyncAt: null, gscBatchId: null,
      gscLastError: null, gscPropertyUrl: null, gscTokenExpiresAt: null, gscConnectionVersion: version + 1,
    });
    const fresh = buildAuthorizeUrl(workspaceId, { connectionVersion: version + 1 });
    await handleOAuthCallback(db, { code: google.issueCode(), state: fresh.state });
    await expect(disconnectGsc(db, workspaceId, version)).rejects.toMatchObject({ status: 409 });
    expect((await row(workspaceId)).gscRefreshTokenEnc).toBeTruthy();
  });

  it("refreshes an access token that is inside the 60 s expiry skew with grant_type=refresh_token", async () => {
    const ws = await workspace();
    const t0 = new Date();
    await handleOAuthCallback(db, { code: google.issueCode("1//refresh-skew-test"), state: buildAuthorizeUrl(ws.workspaceId, { now: t0 }).state }, { now: t0 });
    const first = decryptSecret((await row(ws.workspaceId)).gscAccessTokenEnc!);

    // 30 s before expiry: inside the skew window → refresh.
    const later = new Date(t0.getTime() + (google.state.accessTokenTtlSeconds - 30) * 1000);
    const before = google.requests.length;
    const refreshed = await getValidAccessToken(db, ws.workspaceId, { now: later });
    expect(refreshed).not.toBe(first);
    expect(google.state.accessTokens.has(refreshed)).toBe(true);
    const call = google.requests.slice(before).find((r) => r.path === "/token")!;
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(call.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "1//refresh-skew-test",
      client_id: google.state.clientId,
      client_secret: google.state.clientSecret,
    });
    const r = await row(ws.workspaceId);
    expect(decryptSecret(r.gscAccessTokenEnc!)).toBe(refreshed);
    expect(decryptSecret(r.gscRefreshTokenEnc!)).toBe("1//refresh-skew-test"); // Google sends no new refresh token
    expect(r.gscTokenExpiresAt!.getTime()).toBe(later.getTime() + google.state.accessTokenTtlSeconds * 1000);
  });

  it("invalid_grant → GscAuthError, gsc_last_error set, critical gsc_token_expired health alert; reconnect clears it", async () => {
    const ws = await workspace();
    const t0 = new Date();
    await handleOAuthCallback(db, { code: google.issueCode("1//refresh-revoked-test"), state: buildAuthorizeUrl(ws.workspaceId, { now: t0 }).state }, { now: t0 });
    await setGscMode(db, ws.workspaceId, "live_oauth");
    google.state.refreshTokens.set("1//refresh-revoked-test", "revoked"); // user revoked access in their Google account

    const expired = new Date(t0.getTime() + 2 * 3600_000);
    const err = await getValidAccessToken(db, ws.workspaceId, { now: expired }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GscAuthError);
    expect(err).toMatchObject({ code: "invalid_grant", retryable: false });
    expect(String((err as Error).message)).not.toContain("1//refresh-revoked-test");

    const r = await row(ws.workspaceId);
    expect(r.gscLastError).toMatch(/^invalid_grant: .*expired or revoked/);
    expect(r.gscRefreshTokenEnc).not.toBeNull(); // kept: the alert is "expired", not "missing"

    const health = await computeHealth(db, ws.workspaceId, { now: expired });
    expect(health.status).toBe("critical");
    const alert = health.alerts.find((a) => a.kind === "gsc_token_expired")!;
    expect(alert).toMatchObject({ id: `gsc_token_expired:${ws.workspaceId}`, severity: "critical" });
    expect(alert.detail).toContain("invalid_grant");
    expect(health.alerts[0]!.severity).toBe("critical");
    expect(health.gsc).toMatchObject({ connected: true, needsReconnect: true, mode: "live_oauth", label: "Live GSC OAuth" });

    // probeToken re-checks the grant itself (still revoked → still critical, error re-recorded).
    const probed = await computeHealth(db, ws.workspaceId, { now: expired, probeToken: true });
    expect(probed.alerts.some((a) => a.kind === "gsc_token_expired" && a.severity === "critical")).toBe(true);

    // Reconnecting stores a fresh grant and clears the alert.
    await handleOAuthCallback(db, { code: google.issueCode("1//refresh-reconnected"), state: buildAuthorizeUrl(ws.workspaceId, { now: expired, connectionVersion: (await row(ws.workspaceId)).gscConnectionVersion }).state }, { now: expired });
    const healed = await computeHealth(db, ws.workspaceId, { now: expired });
    expect(healed.alerts.some((a) => a.kind === "gsc_token_expired")).toBe(false);
    expect((await row(ws.workspaceId)).gscLastError).toBeNull();
  });

  it("live mode without a stored token → critical gsc_token_missing; fixture mode → info gsc_fixture_mode", async () => {
    const ws = await workspace();
    const fixture = await computeHealth(db, ws.workspaceId);
    const info = fixture.alerts.find((a) => a.kind === "gsc_fixture_mode")!;
    expect(info).toMatchObject({ severity: "info", id: `gsc_fixture_mode:${ws.workspaceId}` });
    expect(info.title).toBe("No search traffic data in use");
    expect(fixture.alerts.some((a) => a.kind === "gsc_token_missing")).toBe(false);

    const status = await setGscMode(db, ws.workspaceId, "live_oauth");
    expect(status).toMatchObject({ mode: "live_oauth", label: "Live GSC OAuth", connected: false });
    const live = await computeHealth(db, ws.workspaceId);
    expect(live.status).toBe("critical");
    expect(live.alerts[0]).toMatchObject({ kind: "gsc_token_missing", severity: "critical", id: `gsc_token_missing:${ws.workspaceId}` });
    expect(live.alerts.some((a) => a.kind === "gsc_fixture_mode")).toBe(false);
    await expect(getValidAccessToken(db, ws.workspaceId)).rejects.toMatchObject({ code: "token_missing" });
  });

  it("records no_property when the Google account cannot read the workspace's site", async () => {
    const ws = await workspace();
    google.state.sites = [{ siteUrl: "https://unrelated.example/", permissionLevel: "siteOwner" }];
    const result = await handleOAuthCallback(db, { code: google.issueCode(), state: buildAuthorizeUrl(ws.workspaceId).state });
    expect(result.propertyUrl).toBeNull();
    const r = await row(ws.workspaceId);
    expect(r.gscRefreshTokenEnc).not.toBeNull();
    expect(r.gscLastError).toMatch(/^no_property: .*unrelated\.example/);
  });
});

describe("pickGscProperty", () => {
  const sites = (...s: [string, string][]) => s.map(([siteUrl, permissionLevel]) => ({ siteUrl, permissionLevel }));
  it("prefers the domain property, then the URL-prefix property, never unverified ones", () => {
    expect(pickGscProperty("https://www.acme.com", sites(["https://acme.com/", "siteOwner"], ["sc-domain:acme.com", "siteFullUser"]))).toBe("sc-domain:acme.com");
    expect(pickGscProperty("https://acme.com", sites(["https://www.acme.com/", "siteRestrictedUser"]))).toBe("https://www.acme.com/");
    expect(pickGscProperty("https://acme.com", sites(["sc-domain:acme.com", "siteUnverifiedUser"]))).toBeNull();
    expect(pickGscProperty("https://blog.acme.com", sites(["sc-domain:acme.com", "siteOwner"]))).toBe("sc-domain:acme.com");
    expect(pickGscProperty("https://acme.com", sites(["sc-domain:acme.com", "siteOwner"], ["https://acme.com/", "siteOwner"]), "https://acme.com/")).toBe(
      "https://acme.com/",
    );
  });
});
