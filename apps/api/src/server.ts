/**
 * Hono app factory: CORS for the Vite SPA, one-line request logging, uniform JSON errors, every route under /api.
 * Pure wiring — no listening socket here (main.ts serves it; tests call `app.request()`).
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppDeps } from "./api/deps.js";
import { ApiError, toErrorBody } from "./api/errors.js";
import { activityRoutes } from "./routes/activity.js";
import { brandRoutes } from "./routes/brand.js";
import { evalRoutes } from "./routes/evals.js";
import { eventRoutes } from "./routes/events.js";
import { gscRoutes } from "./routes/gsc.js";
import { healthRoutes } from "./routes/health.js";
import { opsRoutes } from "./routes/ops.js";
import { reviewRoutes } from "./routes/review.js";
import { runRoutes } from "./routes/runs.js";
import { signalRoutes } from "./routes/signals.js";
import { webhookRoutes } from "./routes/webhook.js";
import { workspaceActionRoutes } from "./routes/workspace-actions.js";
import { workspaceRoutes } from "./routes/workspaces.js";

export type { AppDeps } from "./api/deps.js";

export const CORS_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

export function createApp(deps: AppDeps): Hono {
  const log = deps.log ?? console.log;
  const app = new Hono();
  const appUrl = deps.appBaseUrl ?? process.env.APP_BASE_URL;
  const allowedOrigins = [...CORS_ORIGINS, ...(appUrl ? [new URL(appUrl).origin] : [])];

  app.use(
    "*",
    cors({
      origin: allowedOrigins,
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Last-Event-ID"],
      maxAge: 600,
    }),
  );

  // CORS alone only hides responses. Reject cross-site browser writes before they spend budget or mutate data.
  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !allowedOrigins.includes(origin)) {
      throw new ApiError(403, "origin_not_allowed", "This browser origin is not allowed to change this local workspace.");
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const t0 = performance.now();
    await next();
    log(`[api] ${c.req.method} ${c.req.path} ${c.res.status} ${Math.round(performance.now() - t0)}ms`);
  });

  app.onError((err, c) => {
    const { status, body } = toErrorBody(err);
    if (status >= 500) {
      // Full detail stays in the server log; the client only gets the generic body.
      log(`[api] ${c.req.method} ${c.req.path} → ${status}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
    return c.json(body, status);
  });

  app.notFound((c) => c.json({ error: { code: "not_found", message: `no route for ${c.req.method} ${c.req.path}` } }, 404));

  const api = new Hono();
  api.route("/", activityRoutes(deps));
  api.route("/", healthRoutes(deps));
  api.route("/", workspaceRoutes(deps));
  api.route("/", workspaceActionRoutes(deps));
  api.route("/", runRoutes(deps));
  api.route("/", reviewRoutes(deps));
  api.route("/", brandRoutes(deps));
  api.route("/", signalRoutes(deps));
  api.route("/", opsRoutes(deps));
  api.route("/", gscRoutes(deps));
  api.route("/", evalRoutes(deps));
  api.route("/", eventRoutes(deps));
  api.route("/", webhookRoutes(deps));
  app.route("/api", api);

  return app;
}
