/**
 * Typed client for the M2 API (docs/m2-api.md). Import everything API-related from `$lib/api`.
 * Domain modules live in `src/lib/api/`; `http.ts` is the shared core.
 */
export * from "./api/http";
export * from "./api/events";
export * from "./api/workspaces";
export * from "./api/runs";
export * from "./api/brand";
export * from "./api/signals";
export * from "./api/ops";
export * from "./api/gsc";
export * from "./api/evals";
export * from "./api/webhook";
