import type { Db } from "../db/client.js";
import type { EventSubscriber } from "../events/bus.js";
import type { LlmProvider } from "../llm/types.js";
import type { WorkflowEngine } from "../worker/engine.js";
import { ApiError } from "./errors.js";

export interface AppDeps {
  db: Db;
  /**
   * The durable workflow engine (pg-boss). null = this process cannot enqueue (no pg-boss connection): read routes
   * still work, routes that need the engine answer 503 `worker_unavailable`.
   */
  engine: WorkflowEngine | null;
  /** LISTEN/NOTIFY fan-out for SSE; defaults to the process-wide `getEventSubscriber()`. */
  subscriber?: EventSubscriber;
  /** Directory holding golden-set.json / negative-controls.json / rounds (default: repo `evals/`). */
  evalsDir?: string;
  /** The app's LLM provider (eval runs with `judge: true`; health reporting). */
  llm?: LlmProvider;
  /** Request-log sink (default console.log). Pass `() => {}` to silence (tests). */
  log?: (line: string) => void;
  /** Aborted on shutdown: open SSE streams end so the HTTP server can close. */
  shutdownSignal?: AbortSignal;
  /** SSE heartbeat interval (default 15 s). */
  heartbeatMs?: number;
  /** Where the GSC OAuth callback page links back to (default env APP_BASE_URL ?? http://localhost:5173). */
  appBaseUrl?: string;
}

/** The engine, or 503 `worker_unavailable` when this process has none (or it is not started / already stopped). */
export function requireEngine(deps: AppDeps, action: string): WorkflowEngine {
  const engine = deps.engine;
  if (!engine || !engine.started) {
    throw new ApiError(
      503,
      "worker_unavailable",
      `cannot ${action}: the workflow engine is not running in this API process (start the API with ENGINE_DISABLED unset)`,
    );
  }
  return engine;
}

/** The engine when it is running, else null (for routes that degrade gracefully). */
export const runningEngine = (deps: AppDeps): WorkflowEngine | null => (deps.engine?.started ? deps.engine : null);
