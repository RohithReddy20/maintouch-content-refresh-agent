/**
 * TEST-ONLY support for src/gsc + src/health tests. Never imported by production code.
 *
 * - startFakeGoogle(): an in-process HTTP server implementing the real wire protocol of the endpoints the GSC
 *   connector calls: the OAuth2 token endpoint (application/x-www-form-urlencoded POST, JSON responses, Google error
 *   bodies such as { error: "invalid_grant" }), Search Console sites.list and searchanalytics.query (Bearer auth,
 *   startRow / rowLimit pagination, Google JSON errors).
 * - createTestWorkspace(): a throwaway workspace on https://test-<uuid>.invalid with pages; delete it with
 *   cleanupFixture (src/refresh/test-fixtures.ts). Never touches the seeded maintouch.com workspace.
 */
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { renderSectionsMarkdown, sha256Hex, type PageSection } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { pages, workspaces } from "../db/schema.js";
import type { GscApiRow } from "../gsc/client.js";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface FakeGoogleState {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scope: string;
  /** Authorization codes the consent screen "issued" (single use, like Google). */
  codes: Map<string, { refreshToken: string | null }>;
  /** Refresh tokens and whether Google still honours them. */
  refreshTokens: Map<string, "valid" | "revoked">;
  /** Access tokens the API accepts. */
  accessTokens: Set<string>;
  accessTokenTtlSeconds: number;
  sites: { siteUrl: string; permissionLevel: string }[];
  /** Daily rows, keys = [date, page, query]. */
  rows: GscApiRow[];
  /** Respond 503 to the next N API calls (retry tests). */
  failNextApiCalls: number;
  issued: number;
}

export interface FakeGoogle {
  origin: string;
  authUrl: string;
  tokenUrl: string;
  apiBase: string;
  state: FakeGoogleState;
  requests: RecordedRequest[];
  /** Simulate the user completing consent: returns a fresh authorization code. */
  issueCode(refreshToken?: string | null): string;
  close(): Promise<void>;
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function googleError(res: import("node:http").ServerResponse, code: number, status: string, message: string, reason: string) {
  json(res, code, { error: { code, message, status, errors: [{ message, domain: "global", reason }] } });
}

export async function startFakeGoogle(init: Partial<Omit<FakeGoogleState, "codes" | "refreshTokens" | "accessTokens" | "issued">> = {}): Promise<FakeGoogle> {
  const state: FakeGoogleState = {
    clientId: "test-client-id.apps.googleusercontent.com",
    clientSecret: "test-client-secret",
    redirectUri: "http://localhost:3001/api/gsc/oauth/callback",
    scope: "https://www.googleapis.com/auth/webmasters.readonly",
    accessTokenTtlSeconds: 3599,
    sites: [],
    rows: [],
    failNextApiCalls: 0,
    ...init,
    codes: new Map(),
    refreshTokens: new Map(),
    accessTokens: new Set(),
    issued: 0,
  };
  const requests: RecordedRequest[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://fake.local");
      requests.push({ method: req.method ?? "GET", path: url.pathname, headers: req.headers, body });

      /* ---------------- OAuth token endpoint ---------------- */
      if (url.pathname === "/token") {
        if (req.method !== "POST") return json(res, 405, { error: "invalid_request" });
        if (!(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
          return json(res, 400, { error: "invalid_request", error_description: "Bad Request" });
        }
        const form = new URLSearchParams(body);
        if (form.get("client_id") !== state.clientId || form.get("client_secret") !== state.clientSecret) {
          return json(res, 401, { error: "invalid_client", error_description: "Unauthorized" });
        }
        const issueAccess = () => {
          const token = `ya29.fake-access-${++state.issued}`;
          state.accessTokens.add(token);
          return token;
        };
        if (form.get("grant_type") === "authorization_code") {
          const code = form.get("code") ?? "";
          const entry = state.codes.get(code);
          if (!entry || form.get("redirect_uri") !== state.redirectUri) {
            return json(res, 400, { error: "invalid_grant", error_description: "Malformed auth code." });
          }
          state.codes.delete(code);
          if (entry.refreshToken) state.refreshTokens.set(entry.refreshToken, "valid");
          return json(res, 200, {
            access_token: issueAccess(),
            expires_in: state.accessTokenTtlSeconds,
            ...(entry.refreshToken ? { refresh_token: entry.refreshToken } : {}),
            scope: state.scope,
            token_type: "Bearer",
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          const rt = form.get("refresh_token") ?? "";
          if (state.refreshTokens.get(rt) !== "valid") {
            return json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
          }
          return json(res, 200, { access_token: issueAccess(), expires_in: state.accessTokenTtlSeconds, scope: state.scope, token_type: "Bearer" });
        }
        return json(res, 400, { error: "unsupported_grant_type", error_description: "Invalid grant_type" });
      }

      /* ---------------- Search Console API v3 ---------------- */
      if (url.pathname.startsWith("/webmasters/v3/")) {
        if (state.failNextApiCalls > 0) {
          state.failNextApiCalls--;
          return googleError(res, 503, "UNAVAILABLE", "The service is currently unavailable.", "backendError");
        }
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!state.accessTokens.has(token)) {
          return googleError(res, 401, "UNAUTHENTICATED", "Request had invalid authentication credentials.", "authError");
        }
        if (req.method === "GET" && url.pathname === "/webmasters/v3/sites") {
          return json(res, 200, state.sites.length ? { siteEntry: state.sites } : {});
        }
        const m = /^\/webmasters\/v3\/sites\/([^/]+)\/searchAnalytics\/query$/.exec(url.pathname);
        if (req.method === "POST" && m) {
          const site = decodeURIComponent(m[1]!);
          if (!state.sites.some((s) => s.siteUrl === site && s.permissionLevel !== "siteUnverifiedUser")) {
            return googleError(res, 403, "PERMISSION_DENIED", `User does not have sufficient permission for site '${site}'.`, "forbidden");
          }
          let q: { startDate?: string; endDate?: string; dimensions?: string[]; rowLimit?: number; startRow?: number };
          try {
            q = JSON.parse(body) as typeof q;
          } catch {
            return googleError(res, 400, "INVALID_ARGUMENT", "Invalid JSON payload received.", "badRequest");
          }
          if (!q.startDate || !q.endDate) return googleError(res, 400, "INVALID_ARGUMENT", "startDate and endDate are required", "badRequest");
          const rowLimit = Math.min(25_000, q.rowLimit ?? 1000);
          const startRow = q.startRow ?? 0;
          const inRange = state.rows.filter((r) => r.keys[0]! >= q.startDate! && r.keys[0]! <= q.endDate!);
          const page = inRange.slice(startRow, startRow + rowLimit);
          return json(res, 200, page.length ? { rows: page, responseAggregationType: "byPage" } : { responseAggregationType: "byPage" });
        }
        return googleError(res, 404, "NOT_FOUND", "Not Found", "notFound");
      }
      json(res, 404, { error: "not_found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let codeSeq = 0;
  return {
    origin,
    authUrl: `${origin}/o/oauth2/v2/auth`,
    tokenUrl: `${origin}/token`,
    apiBase: `${origin}/webmasters/v3`,
    state,
    requests,
    issueCode(refreshToken: string | null = `1//fake-refresh-${codeSeq + 1}`) {
      const code = `4/fake-code-${++codeSeq}`;
      state.codes.set(code, { refreshToken });
      return code;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/* ------------------------------------------------------------------ */
/* Throwaway workspaces                                                */
/* ------------------------------------------------------------------ */

export interface TestPageInput {
  path: string;
  pageType?: (typeof pages.$inferInsert)["pageType"];
  title?: string;
  h1?: string;
  markdown?: string;
  lastCrawledAt?: Date;
  locked?: boolean;
}

export interface TestWorkspace {
  workspaceId: string;
  siteUrl: string;
  pageIds: Record<string, string>;
  urlOf(path: string): string;
}

/** Insert a throwaway workspace (+ pages). Delete with cleanupFixture(db, workspaceId). */
export async function createTestWorkspace(
  db: Db,
  input: { pages?: TestPageInput[]; workspace?: Partial<typeof workspaces.$inferInsert> } = {},
): Promise<TestWorkspace> {
  const id = crypto.randomUUID();
  const siteUrl = `https://test-${id}.invalid`;
  const [ws] = await db
    .insert(workspaces)
    .values({ name: `test ${id}`, siteUrl, sitemapUrl: `${siteUrl}/sitemap.xml`, ...input.workspace })
    .returning({ id: workspaces.id });
  const workspaceId = ws!.id;
  const pageIds: Record<string, string> = {};
  for (const p of input.pages ?? []) {
    const url = `${siteUrl}${p.path}`;
    const title = p.title ?? p.path;
    const h1 = p.h1 ?? title;
    const sections: PageSection[] = [{ heading: "", anchor: "__intro", level: 1, order: 0, markdown: p.markdown ?? `Placeholder body for ${p.path}.` }];
    const markdown = p.markdown ?? renderSectionsMarkdown(h1, sections);
    const [row] = await db
      .insert(pages)
      .values({
        workspaceId,
        url,
        path: p.path,
        pageType: p.pageType ?? "blog",
        title,
        h1,
        canonicalUrl: url,
        httpStatus: 200,
        contentHash: sha256Hex(markdown),
        wordCount: markdown.split(/\s+/).length,
        markdown,
        sections,
        internalLinks: [],
        externalLinks: [],
        locked: p.locked ?? false,
        rawHtmlBytes: markdown.length,
        lastCrawledAt: p.lastCrawledAt ?? new Date(),
      })
      .returning({ id: pages.id });
    pageIds[p.path] = row!.id;
  }
  return { workspaceId, siteUrl, pageIds, urlOf: (path) => `${siteUrl}${path}` };
}
