/**
 * Google Search Console: connection status, data-source mode toggle ("Fixture Replay" / "Live GSC OAuth"),
 * OAuth authorize + callback (a browser navigation: answers with a small HTML page, never JSON), and live sync.
 */
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { GscSourceSchema } from "@maintouch/shared";
import { requireEngine, runningEngine, type AppDeps } from "../api/deps.js";
import { ApiError } from "../api/errors.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { parseJson, parseParams, parseQuery, queryBool, WsParams } from "../api/validate.js";
import { buildAuthorizeUrl, handleOAuthCallback, STATE_TTL_MS, verifyOAuthState } from "../gsc/oauth.js";
import { disconnectGsc, gscStatus, setGscMode } from "../gsc/status.js";

const ModeBody = z.strictObject({ mode: GscSourceSchema });
const AuthorizeQuery = z.object({ redirect: queryBool.optional() });
const CallbackQuery = z.object({
  code: z.string().max(4000).optional(),
  state: z.string().max(4000).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(1000).optional(),
});

const DEFAULT_APP_BASE_URL = "http://localhost:5173";

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);

function callbackPage(o: { ok: boolean; title: string; detail: string; backUrl: string }): string {
  const refresh = o.ok ? `<meta http-equiv="refresh" content="3;url=${escapeHtml(o.backUrl)}">` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Search Console ${o.ok ? "connected" : "connection failed"}</title>${refresh}
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}
h1{font-size:1.25rem;color:${o.ok ? "#14532d" : "#7f1d1d"}}p{color:#444}a{color:#1d4ed8}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}p{color:#bbb}a{color:#93c5fd}h1{color:${o.ok ? "#86efac" : "#fca5a5"}}}</style>
</head><body><h1>${escapeHtml(o.title)}</h1><p>${escapeHtml(o.detail)}</p>
<p><a href="${escapeHtml(o.backUrl)}">Back to Content Refresh</a></p></body></html>`;
}

export function gscRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;
  const appBase = (deps.appBaseUrl ?? process.env.APP_BASE_URL ?? DEFAULT_APP_BASE_URL).replace(/\/+$/, "");
  /** Back to the SPA's AEO & priorities view (hash routes: `#/<view>?ws=<id>`), carrying the OAuth outcome. */
  const backUrl = (workspaceId: string | null, status: string) => {
    const q = new URLSearchParams();
    if (workspaceId) q.set("ws", workspaceId);
    q.set("gsc", status);
    return `${appBase}/#/aeo?${q.toString()}`;
  };

  app.get("/workspaces/:ws/gsc/status", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json({ ...await gscStatus(db, ws), queueAvailable: !!runningEngine(deps) });
  });

  /** Switches which gsc_metrics source the prioritizer reads; reconciles the daily live-sync schedule. */
  app.post("/workspaces/:ws/gsc/mode", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { mode } = await parseJson(c, ModeBody);
    const status = await setGscMode(db, ws, mode);
    const engine = runningEngine(deps);
    const schedules = engine ? await engine.syncSchedules() : null;
    return c.json({
      status,
      schedules,
      schedulesNote: engine ? null : "saved; the daily gsc-sync schedule is reconciled when a workflow engine next starts",
    });
  });

  app.post("/workspaces/:ws/gsc/disconnect", async c => {
    const { ws } = parseParams(c, WsParams);
    const { connectionVersion } = await parseJson(c, z.strictObject({
      connectionVersion: z.number().int().min(0).max(2147483646), confirmed: z.literal(true),
    }));
    await requireWorkspace(db, ws);
    const status = await disconnectGsc(db, ws, connectionVersion);
    const engine = runningEngine(deps);
    // Credential removal has already committed. A scheduler failure must not imply a retry is needed.
    let schedulePending = !engine;
    if (engine) {
      try {
        const schedules = await engine.syncSchedules();
        schedulePending = schedules.errors.some(e => e.key === ws);
      } catch { schedulePending = true; }
    }
    return c.json({ status, schedulePending });
  });

  app.get("/workspaces/:ws/gsc/oauth/authorize", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { redirect } = parseQuery(c, AuthorizeQuery);
    const site = await requireWorkspace(db, ws);
    const { url } = buildAuthorizeUrl(ws, { connectionVersion: site.gscConnectionVersion });
    c.header("Cache-Control", "no-store");
    if (redirect) return c.redirect(url, 302);
    return c.json({ workspaceId: ws, url, expiresInSec: Math.round(STATE_TTL_MS / 1000) });
  });

  /** Google redirects the browser here (GOOGLE_REDIRECT_URI). Connecting never switches the data-source mode. */
  app.get("/gsc/oauth/callback", async (c) => {
    const q = parseQuery(c, CallbackQuery);
    let stateWs: string | null = null;
    try {
      if (q.state) stateWs = verifyOAuthState(q.state).workspaceId;
    } catch {
      stateWs = null;
    }
    if (q.error) {
      const detail = `Google returned "${q.error}"${q.error_description ? `: ${q.error_description}` : ""}. Nothing was changed.`;
      return c.html(callbackPage({ ok: false, title: "Search Console was not connected", detail, backUrl: backUrl(stateWs, "error") }), 400);
    }
    if (!q.code || !q.state) {
      return c.html(
        callbackPage({ ok: false, title: "Invalid OAuth callback", detail: "The callback is missing its code or state.", backUrl: backUrl(stateWs, "error") }),
        400,
      );
    }
    try {
      const { workspaceId, propertyUrl } = await handleOAuthCallback(db, { code: q.code, state: q.state });
      let syncNote = "";
      const engine = runningEngine(deps);
      if (propertyUrl && engine) {
        try {
          await engine.syncSchedules();
          await engine.enqueueGscSync(workspaceId);
          syncNote = " A first sync of the last 16 weeks has been queued.";
        } catch {
          syncNote = " Start a sync from the app.";
        }
      }
      const detail = propertyUrl
        ? `Connected to ${propertyUrl}.${syncNote} The data source stays as it was until you switch it to Live GSC OAuth.`
        : "Connected, but no verified Search Console property matches this site. Check the account's access and reconnect.";
      return c.html(callbackPage({ ok: true, title: "Search Console connected", detail, backUrl: backUrl(workspaceId, propertyUrl ? "connected" : "no_property") }));
    } catch (err) {
      const raw = (err as { status?: unknown } | null)?.status;
      const safeStatus: ContentfulStatusCode =
        typeof raw === "number" && Number.isInteger(raw) && raw >= 400 && raw <= 599 ? (raw as ContentfulStatusCode) : 500;
      const detail = safeStatus < 500 && err instanceof Error ? err.message : "The connection could not be completed. Try again.";
      if (safeStatus >= 500) deps.log?.(`[api] GSC OAuth callback failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      return c.html(callbackPage({ ok: false, title: "Search Console was not connected", detail, backUrl: backUrl(stateWs, "error") }), safeStatus);
    }
  });

  app.post("/workspaces/:ws/gsc/sync", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const engine = requireEngine(deps, "queue a GSC sync");
    const status = await gscStatus(db, ws);
    if (!status.connected) {
      throw new ApiError(409, "gsc_not_connected", "connect Google Search Console first (GET /gsc/oauth/authorize)", {
        oauthConfigured: status.oauthConfigured,
      });
    }
    const jobId = await engine.enqueueGscSync(ws);
    return c.json({ workspaceId: ws, jobId, queued: jobId !== null }, 202);
  });

  return app;
}
