/**
 * Google OAuth2 for Search Console (authorization-code flow, offline access) — product spec §2.6.
 *
 * Flow: buildAuthorizeUrl → Google consent → GET /api/gsc/oauth/callback?code&state → handleOAuthCallback
 * (verify signed state, exchange the code, store refresh + access token encrypted with AES-256-GCM, pick the
 * Search Console property for the workspace's site) → getValidAccessToken refreshes on demand.
 *
 * Config (read at call time): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
 * (default http://localhost:3001/api/gsc/oauth/callback), endpoint overrides GOOGLE_OAUTH_AUTH_URL /
 * GOOGLE_OAUTH_TOKEN_URL, state-signing key GSC_OAUTH_STATE_SECRET (default: random key generated once at
 * .data/secrets/oauth-state.key, mode 0600). Every function also takes explicit overrides (tests use a local server).
 *
 * Failures that break the connection are written to `workspaces.gsc_last_error` as "<code>: <message>" so the
 * health monitor surfaces them (silent-failure check). Tokens are never logged or put in error messages.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { loadOrCreateSecretFile } from "../lib/secret-file.js";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { urlKey } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { archivedWebsite } from "../db/activity.js";
import { workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { DATA_DIR, decryptSecret, encryptSecret, randomSecret } from "../lib/crypto.js";
import { listSites, type GscClientOptions } from "./client.js";

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const DEFAULT_GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const DEFAULT_GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const DEFAULT_GOOGLE_REDIRECT_URI = "http://localhost:3001/api/gsc/oauth/callback";
/** Signed OAuth `state` lifetime. */
export const STATE_TTL_MS = 10 * 60_000;
/** Refresh the access token when it expires within this window. */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type GscErrorCode =
  | "not_configured"
  | "invalid_state"
  | "state_expired"
  | "connection_changed"
  | "workspace_not_found"
  | "token_missing"
  | "no_refresh_token"
  | "insufficient_scope"
  | "invalid_grant"
  | "invalid_client"
  | "token_exchange_failed"
  | "token_refresh_failed"
  | "unauthorized"
  | "no_property"
  | "property_lookup_failed"
  | "sync_failed";

/** Codes that mean "the stored credentials do not work" — the health monitor raises gsc_token_expired for them. */
export const GSC_AUTH_ERROR_CODES: ReadonlySet<GscErrorCode> = new Set<GscErrorCode>([
  "invalid_grant",
  "invalid_client",
  "insufficient_scope",
  "token_refresh_failed",
  "unauthorized",
  "not_configured",
]);

export class GscError extends Error {
  /** Read by the workflow engine (isRetryable duck-typing): false = do not retry the job. */
  readonly retryable: boolean;
  constructor(
    readonly code: GscErrorCode,
    message: string,
    /** Suggested HTTP status for the API layer. */
    readonly status: number,
    retryable = false,
  ) {
    super(message);
    this.name = new.target.name;
    this.retryable = retryable;
  }
}

/** Credentials are missing, revoked, expired or misconfigured. Never retryable: a human must reconnect. */
export class GscAuthError extends GscError {
  constructor(code: GscErrorCode, message: string, status = 401) {
    super(code, message, status, false);
  }
}

/** Parse `workspaces.gsc_last_error` ("<code>: <message>"). */
export function parseGscLastError(lastError: string | null | undefined): { code: string; message: string } | null {
  if (!lastError) return null;
  const m = /^([a-z_]+):\s*([\s\S]*)$/.exec(lastError);
  return m ? { code: m[1]!, message: m[2]! } : { code: "unknown", message: lastError };
}

export function isAuthLastError(lastError: string | null | undefined): boolean {
  const parsed = parseGscLastError(lastError);
  return parsed !== null && GSC_AUTH_ERROR_CODES.has(parsed.code as GscErrorCode);
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authUrl: string;
  tokenUrl: string;
}

export interface GscOAuthOptions {
  now?: Date;
  config?: Partial<GoogleOAuthConfig>;
  fetch?: typeof fetch;
  /** Search Console API options (base URL override) for the property lookup. */
  api?: GscClientOptions;
}

export function googleOAuthConfig(overrides: Partial<GoogleOAuthConfig> = {}): GoogleOAuthConfig {
  const env = process.env;
  return {
    clientId: overrides.clientId ?? env.GOOGLE_CLIENT_ID ?? "",
    clientSecret: overrides.clientSecret ?? env.GOOGLE_CLIENT_SECRET ?? "",
    redirectUri: overrides.redirectUri ?? (env.GOOGLE_REDIRECT_URI || DEFAULT_GOOGLE_REDIRECT_URI),
    authUrl: overrides.authUrl ?? (env.GOOGLE_OAUTH_AUTH_URL || DEFAULT_GOOGLE_AUTH_URL),
    tokenUrl: overrides.tokenUrl ?? (env.GOOGLE_OAUTH_TOKEN_URL || DEFAULT_GOOGLE_TOKEN_URL),
  };
}

export function gscOAuthConfigured(overrides: Partial<GoogleOAuthConfig> = {}): boolean {
  const c = googleOAuthConfig(overrides);
  return c.clientId.trim() !== "" && c.clientSecret.trim() !== "";
}

function requireConfig(overrides: Partial<GoogleOAuthConfig> | undefined): GoogleOAuthConfig {
  const c = googleOAuthConfig(overrides);
  if (!c.clientId.trim() || !c.clientSecret.trim()) {
    throw new GscAuthError("not_configured", "Google OAuth is not configured: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET", 503);
  }
  return c;
}

/* ------------------------------------------------------------------ */
/* Signed state (CSRF)                                                 */
/* ------------------------------------------------------------------ */

const STATE_KEY_FILE = path.join(DATA_DIR, "secrets", "oauth-state.key");
let stateKey: Buffer | undefined;

function loadStateKey(): Buffer {
  const fromEnv = process.env.GSC_OAUTH_STATE_SECRET;
  if (fromEnv) return Buffer.from(fromEnv, "utf8");
  if (stateKey) return stateKey;
  stateKey = Buffer.from(loadOrCreateSecretFile(STATE_KEY_FILE, () => randomSecret(32)), "utf8");
  if (stateKey.length === 0) {
    stateKey = undefined;
    throw new Error("The saved OAuth state secret is empty. Restore it before reconnecting Search Console.");
  }
  return stateKey;
}

interface StatePayload {
  /** Workspace connection version when the user opened consent. */
  v?: number;
  /** workspace id */
  w: string;
  /** nonce */
  n: string;
  /** expiry, unix ms */
  e: number;
}

function signState(payloadB64: string): string {
  return createHmac("sha256", loadStateKey()).update(`gsc-oauth-state.v1.${payloadB64}`).digest("base64url");
}

/** Verify a state produced by buildAuthorizeUrl: HMAC (timing-safe), shape and expiry. */
export function verifyOAuthState(state: string, opts: { now?: Date } = {}): { workspaceId: string; nonce: string; expiresAt: Date; connectionVersion: number } {
  const [payloadB64, sig, extra] = state.split(".");
  if (!payloadB64 || !sig || extra !== undefined) throw new GscAuthError("invalid_state", "OAuth state is malformed", 400);
  const expected = Buffer.from(signState(payloadB64), "utf8");
  const given = Buffer.from(sig, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new GscAuthError("invalid_state", "OAuth state signature is invalid", 400);
  }
  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as StatePayload;
  } catch {
    throw new GscAuthError("invalid_state", "OAuth state payload is unreadable", 400);
  }
  if (!payload || (payload.v !== undefined && (!Number.isSafeInteger(payload.v) || payload.v < 0)) || typeof payload.w !== "string" || typeof payload.n !== "string" || typeof payload.e !== "number") {
    throw new GscAuthError("invalid_state", "OAuth state payload is incomplete", 400);
  }
  const now = (opts.now ?? new Date()).getTime();
  if (payload.e <= now) throw new GscAuthError("state_expired", "OAuth state has expired; start the connection again", 400);
  return { workspaceId: payload.w, connectionVersion: payload.v ?? 0, nonce: payload.n, expiresAt: new Date(payload.e) };
}

/* ------------------------------------------------------------------ */
/* Authorize URL                                                       */
/* ------------------------------------------------------------------ */

export function buildAuthorizeUrl(
  workspaceId: string,
  opts: { now?: Date; config?: Partial<GoogleOAuthConfig>; connectionVersion?: number } = {},
): { url: string; state: string } {
  const config = requireConfig(opts.config);
  const payload: StatePayload = {
    w: workspaceId,
    v: opts.connectionVersion ?? 0,
    n: randomSecret(16),
    e: (opts.now ?? new Date()).getTime() + STATE_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const state = `${payloadB64}.${signState(payloadB64)}`;
  const url = new URL(config.authUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GSC_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

/* ------------------------------------------------------------------ */
/* Token endpoint                                                      */
/* ------------------------------------------------------------------ */

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

async function postToken(
  config: GoogleOAuthConfig,
  params: Record<string, string>,
  failCode: "token_exchange_failed" | "token_refresh_failed",
  doFetch: typeof fetch,
): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await doFetch(config.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...params, client_id: config.clientId, client_secret: config.clientSecret }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new GscError(failCode, `Google token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, 502, true);
  }
  let body: Partial<TokenResponse> & { error?: string; error_description?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // fall through with an empty body
  }
  if (!res.ok || typeof body.access_token !== "string") {
    const desc = body.error_description ? ` (${body.error_description})` : "";
    if (body.error === "invalid_grant") {
      throw new GscAuthError("invalid_grant", `Google rejected the grant: invalid_grant${desc}`);
    }
    if (body.error === "invalid_client" || body.error === "unauthorized_client") {
      throw new GscAuthError("invalid_client", `Google rejected the OAuth client: ${body.error}${desc}`);
    }
    throw new GscError(failCode, `Google token endpoint returned ${res.status}${body.error ? ` ${body.error}` : ""}${desc}`, 502, res.status >= 500 || res.status === 429);
  }
  return {
    access_token: body.access_token,
    expires_in: Number(body.expires_in ?? 3600),
    refresh_token: body.refresh_token,
    scope: body.scope,
    token_type: body.token_type,
  };
}

/* ------------------------------------------------------------------ */
/* Property selection                                                  */
/* ------------------------------------------------------------------ */

/**
 * Pick the Search Console property for `siteUrl` among verified properties: an existing choice that is still
 * accessible, then `sc-domain:<host>` (covers every protocol/subdomain), then the matching URL-prefix property
 * (www / trailing-slash insensitive), then a parent-domain `sc-domain:` property.
 */
export function pickGscProperty(
  siteUrl: string,
  sites: { siteUrl: string; permissionLevel: string }[],
  current?: string | null,
): string | null {
  const verified = sites.filter((s) => s.permissionLevel !== "siteUnverifiedUser").map((s) => s.siteUrl);
  if (current && verified.includes(current)) return current;
  let host: string;
  try {
    host = new URL(siteUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  const domain = verified.find((s) => s.toLowerCase() === `sc-domain:${host}`);
  if (domain) return domain;
  const prefix = verified.find((s) => !s.startsWith("sc-domain:") && urlKey(s, s) === urlKey(siteUrl, siteUrl));
  if (prefix) return prefix;
  return verified.find((s) => s.startsWith("sc-domain:") && host.endsWith(`.${s.slice("sc-domain:".length).toLowerCase()}`)) ?? null;
}

/* ------------------------------------------------------------------ */
/* Callback                                                            */
/* ------------------------------------------------------------------ */

async function loadWorkspace(db: Db, workspaceId: string) {
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) throw new GscError("workspace_not_found", `workspace ${workspaceId} not found`, 404);
  if (ws.archivedAt) throw archivedWebsite();
  return ws;
}

export function connectionChanged() {
  return new GscError("connection_changed", "The Search Console connection changed. Reopen the connection settings and try again.", 409);
}

function sameConnection(workspaceId: string, version: number) {
  return and(eq(workspaces.id, workspaceId), eq(workspaces.gscConnectionVersion, version));
}

async function recordLastError(db: Db, workspaceId: string, version: number, code: GscErrorCode, message: string, extra: Partial<typeof workspaces.$inferInsert> = {}) {
  const [updated] = await db
    .update(workspaces)
    .set({ gscLastError: `${code}: ${message}`, updatedAt: new Date(), ...extra })
    .where(sameConnection(workspaceId, version)).returning({ id: workspaces.id });
  if (!updated) throw connectionChanged();
  await emitEvent(db, { type: "health", workspaceId, alertIds: [`gsc_token_expired:${workspaceId}`, `gsc_sync_stale:${workspaceId}`] });
}

/**
 * OAuth redirect handler: verify state → exchange code → store encrypted tokens → pick the property via sites.list.
 * Code-exchange failures are thrown (the user is in the browser flow) and do not overwrite a working connection.
 */
export async function handleOAuthCallback(
  db: Db,
  params: { code: string; state: string },
  opts: GscOAuthOptions = {},
): Promise<{ workspaceId: string; propertyUrl: string | null }> {
  const now = opts.now ?? new Date();
  const { workspaceId, connectionVersion } = verifyOAuthState(params.state, { now });
  if (!params.code) throw new GscAuthError("invalid_grant", "OAuth callback has no authorization code", 400);
  const config = requireConfig(opts.config);
  const ws = await loadWorkspace(db, workspaceId);
  if (ws.gscConnectionVersion !== connectionVersion) throw connectionChanged();

  const token = await postToken(
    config,
    { grant_type: "authorization_code", code: params.code, redirect_uri: config.redirectUri },
    "token_exchange_failed",
    opts.fetch ?? fetch,
  );
  if (token.scope !== undefined && !token.scope.split(/\s+/).includes(GSC_SCOPE)) {
    throw new GscAuthError("insufficient_scope", "Search Console read access was not granted; reconnect and allow it", 403);
  }
  const refreshTokenEnc = token.refresh_token ? encryptSecret(token.refresh_token) : ws.gscRefreshTokenEnc;
  if (!refreshTokenEnc) {
    throw new GscAuthError("no_refresh_token", "Google returned no refresh token; remove the app's access in your Google account and reconnect", 400);
  }

  let propertyUrl: string | null = ws.gscPropertyUrl;
  let lastError: string | null = null;
  try {
    const sites = await listSites(token.access_token, { ...opts.api, fetch: opts.api?.fetch ?? opts.fetch });
    propertyUrl = pickGscProperty(ws.siteUrl, sites, ws.gscPropertyUrl);
    if (!propertyUrl) {
      const readable = sites.map((s) => `${s.siteUrl} (${s.permissionLevel})`).join(", ") || "none";
      lastError = `no_property: no verified Search Console property matches ${ws.siteUrl}; this Google account can read: ${readable}`;
    }
  } catch (err) {
    lastError = `property_lookup_failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  const [updated] = await db
    .update(workspaces)
    .set({
      gscConnectionVersion: connectionVersion + 1,
      gscRefreshTokenEnc: refreshTokenEnc,
      gscAccessTokenEnc: encryptSecret(token.access_token),
      gscTokenExpiresAt: new Date(now.getTime() + token.expires_in * 1000),
      gscPropertyUrl: propertyUrl,
      ...(propertyUrl !== ws.gscPropertyUrl ? { gscBatchId: null, gscLastSyncAt: null } : {}),
      gscLastError: lastError,
      updatedAt: now,
    })
    .where(sameConnection(workspaceId, connectionVersion)).returning({ id: workspaces.id });
  if (!updated) throw connectionChanged();
  await emitEvent(db, {
    type: "health",
    workspaceId,
    alertIds: [`gsc_token_missing:${workspaceId}`, `gsc_token_expired:${workspaceId}`, `gsc_sync_stale:${workspaceId}`],
  });
  return { workspaceId, propertyUrl };
}

/* ------------------------------------------------------------------ */
/* Access token                                                        */
/* ------------------------------------------------------------------ */

/**
 * A usable access token for the workspace: the stored one while it is valid for more than TOKEN_REFRESH_SKEW_MS,
 * otherwise a refreshed one (persisted encrypted). Refresh failures are recorded in gsc_last_error; invalid_grant
 * (revoked / expired refresh token) throws GscAuthError and the health monitor raises a critical alert.
 */
export async function getValidAccessToken(
  db: Db,
  workspaceId: string,
  opts: GscOAuthOptions & { forceRefresh?: boolean; expectedVersion?: number } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  const ws = await loadWorkspace(db, workspaceId);
  if (opts.expectedVersion !== undefined && ws.gscConnectionVersion !== opts.expectedVersion) throw connectionChanged();
  if (!ws.gscRefreshTokenEnc) {
    throw new GscAuthError("token_missing", `workspace ${workspaceId} has no Google Search Console connection`, 409);
  }
  if (
    !opts.forceRefresh &&
    ws.gscAccessTokenEnc &&
    ws.gscTokenExpiresAt &&
    ws.gscTokenExpiresAt.getTime() - now.getTime() > TOKEN_REFRESH_SKEW_MS
  ) {
    return decryptSecret(ws.gscAccessTokenEnc);
  }

  let token: TokenResponse;
  try {
    const config = requireConfig(opts.config);
    token = await postToken(
      config,
      { grant_type: "refresh_token", refresh_token: decryptSecret(ws.gscRefreshTokenEnc) },
      "token_refresh_failed",
      opts.fetch ?? fetch,
    );
  } catch (err) {
    if (err instanceof GscError) {
      const hint = err instanceof GscAuthError ? " — reconnect Google Search Console" : "";
      await recordLastError(db, workspaceId, ws.gscConnectionVersion, err.code, `${err.message}${hint}`, err.code === "invalid_grant" ? { gscAccessTokenEnc: null } : {});
    }
    throw err;
  }

  const clearError = isAuthLastError(ws.gscLastError);
  const [updated] = await db
    .update(workspaces)
    .set({
      gscAccessTokenEnc: encryptSecret(token.access_token),
      gscTokenExpiresAt: new Date(now.getTime() + token.expires_in * 1000),
      ...(token.refresh_token ? { gscRefreshTokenEnc: encryptSecret(token.refresh_token) } : {}),
      ...(clearError ? { gscLastError: null } : {}),
      updatedAt: now,
    })
    .where(sameConnection(workspaceId, ws.gscConnectionVersion)).returning({ id: workspaces.id });
  if (!updated) throw connectionChanged();
  if (clearError) await emitEvent(db, { type: "health", workspaceId, alertIds: [`gsc_token_expired:${workspaceId}`] });
  return token.access_token;
}

/** Record a Search Console API 401/403 (token accepted by Google's token endpoint but rejected by the API). */
export async function recordGscFailure(db: Db, workspaceId: string, version: number, code: GscErrorCode, message: string): Promise<void> {
  await recordLastError(db, workspaceId, version, code, message);
}
