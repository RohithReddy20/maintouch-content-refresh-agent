/**
 * Uniform API errors: every failure leaves the API as `{ error: { code, message, details? } }`.
 *
 * Mapping (see `toErrorBody`):
 * - `ApiError` → its own status/code.
 * - ZodError (validation) → 400 `validation_error` with the issues as details.
 * - Typed service errors that carry a numeric `status` (`ReviewError`, `PublishError`, `PublishRequestError`,
 *   `GscError`, `WorkspaceNotFoundError`, ...) → that status; `details` (or `problems`) become the details.
 * - State-machine conflicts (run lock, illegal transition, stale state) → 409; `GuardViolationError` (a refresh
 *   guard — lock, cooldown, prioritizer exclusion — refused the page) → 422 with the violations.
 * - Anything else → 500 `internal_error` with a generic message (no stack traces, no internals).
 */
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const notFound = (what: string, id?: string): ApiError =>
  new ApiError(404, "not_found", id ? `${what} ${id} not found` : `${what} not found`);

export const badRequest = (message: string, details?: unknown): ApiError => new ApiError(400, "bad_request", message, details);

export const conflict = (message: string, details?: unknown): ApiError => new ApiError(409, "conflict", message, details);

/** Error class names (from refresh/state-machine.ts) that mean "the resource is not in a state that allows this". */
const CONFLICT_ERROR_NAMES = new Map<string, ContentfulStatusCode>([
  ["RunLockError", 409],
  ["IllegalTransitionError", 409],
  ["StaleRunStateError", 409],
  ["GuardViolationError", 422],
]);

interface ZodLikeIssue {
  path: PropertyKey[];
  message: string;
  code?: string;
}

function isZodError(err: unknown): err is Error & { issues: ZodLikeIssue[] } {
  return err instanceof Error && err.name === "ZodError" && Array.isArray((err as { issues?: unknown }).issues);
}

export function zodIssues(issues: ZodLikeIssue[]): { path: string; message: string; code?: string }[] {
  return issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message, ...(i.code ? { code: i.code } : {}) }));
}

const snake = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();

function isStatus(x: unknown): x is ContentfulStatusCode {
  return typeof x === "number" && Number.isInteger(x) && x >= 400 && x <= 599;
}

/** Map any thrown value to an HTTP status + uniform body. Never exposes stack traces for unknown errors. */
export function toErrorBody(err: unknown): { status: ContentfulStatusCode; body: ErrorBody } {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } },
    };
  }
  if (isZodError(err)) {
    return { status: 400, body: { error: { code: "validation_error", message: "invalid request", details: zodIssues(err.issues) } } };
  }
  if (err instanceof Error) {
    const e = err as Error & { status?: unknown; code?: unknown; details?: unknown; problems?: unknown };
    // Hono HTTPException and typed service errors (ReviewError etc.) carry their own status.
    if (isStatus(e.status)) {
      const code = typeof e.code === "string" && e.code ? e.code : snake(e.name || "error");
      const problems = Array.isArray(e.problems) && e.problems.length ? e.problems : undefined;
      const details = e.details !== undefined ? e.details : problems !== undefined ? { problems } : undefined;
      return {
        status: e.status,
        body: { error: { code, message: e.message, ...(details !== undefined ? { details } : {}) } },
      };
    }
    const conflictStatus = CONFLICT_ERROR_NAMES.get(e.name);
    if (conflictStatus !== undefined) {
      const violations = (e as { violations?: unknown }).violations;
      return {
        status: conflictStatus,
        body: { error: { code: snake(e.name), message: e.message, ...(violations !== undefined ? { details: { violations } } : {}) } },
      };
    }
  }
  return { status: 500, body: { error: { code: "internal_error", message: "internal server error" } } };
}
