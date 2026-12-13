/**
 * HTTP core of the typed API client (docs/m2-api.md). Every domain module in `src/lib/api/` goes through `request`.
 *
 * Base URL: `VITE_API_BASE` when set (e.g. `http://localhost:3001`, the API allows CORS from :5173); otherwise
 * same-origin `/api`, which the Vite dev server proxies to the Hono API (vite.config.ts).
 * Errors: the API always answers `{ error: { code, message, details? } }`; it becomes an `ApiError`. A request that
 * never reaches the API becomes `ApiError` with status 0 and code `network_error`.
 */

export const API_BASE: string = String(import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "");

export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }

  /** True when the API could not be reached at all. */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];
export type Query = Record<string, QueryValue>;

/** `?a=1&b=x` from a query object; undefined / null / "" values are dropped, arrays repeat the key. */
export function qs(query?: Query): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) for (const v of value) params.append(key, String(v));
    else params.append(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** Absolute or same-origin URL of an API path (`/workspaces/…` → `/api/workspaces/…`). For SSE and plain links. */
export function apiUrl(path: string, query?: Query): string {
  return `${API_BASE}/api${path.startsWith("/") ? path : `/${path}`}${qs(query)}`;
}

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
}

function isErrorBody(v: unknown): v is { error: { code: string; message: string; details?: unknown } } {
  if (typeof v !== "object" || v === null || !("error" in v)) return false;
  const e = (v as { error: unknown }).error;
  return typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string";
}

export async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, opts: RequestOptions = {}): Promise<T> {
  const url = apiUrl(path, opts.query);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      headers: opts.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
    text = await res.text();
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError(0, "network_error", "Couldn’t reach Content Refresh. Check your connection and try again.");
  }
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    if (isErrorBody(parsed)) throw new ApiError(res.status, parsed.error.code, parsed.error.message, parsed.error.details);
    throw new ApiError(res.status, `http_${res.status}`, `${method} ${path} failed with HTTP ${res.status}`);
  }
  return parsed as T;
}

export const get = <T>(path: string, query?: Query, signal?: AbortSignal): Promise<T> => request<T>("GET", path, { query, signal });
export const post = <T>(path: string, body?: unknown, query?: Query): Promise<T> => request<T>("POST", path, { body: body ?? {}, query });
export const patch = <T>(path: string, body: unknown): Promise<T> => request<T>("PATCH", path, { body });

/** Human-readable message for any thrown value (UI error states). */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
