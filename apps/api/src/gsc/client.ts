/**
 * Google Search Console API v3 client (sites.list, searchanalytics.query) over `fetch`.
 *
 * Wire format (https://developers.google.com/webmaster-tools/v1/api_reference_index):
 *   GET  {base}/sites                                         → { siteEntry?: [{ siteUrl, permissionLevel }] }
 *   POST {base}/sites/{encodeURIComponent(siteUrl)}/searchAnalytics/query
 *        { startDate, endDate, dimensions, rowLimit ≤ 25000, startRow, type, dataState }  → { rows?: GscApiRow[] }
 * Errors are Google JSON errors: { error: { code, message, status, errors: [{ reason }] } }.
 *
 * Base URL: opts.apiBase ?? GSC_API_BASE ?? https://www.googleapis.com/webmasters/v3 (tests point it at a local server).
 * Access tokens are only ever sent in the Authorization header; they never appear in errors or logs.
 */

export const DEFAULT_GSC_API_BASE = "https://www.googleapis.com/webmasters/v3";
/** Search Analytics hard page-size limit. */
export const GSC_MAX_ROW_LIMIT = 25_000;

export type GscDimension = "page" | "query" | "date";

export interface GscApiRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface SearchAnalyticsRequest {
  startDate: string;
  endDate: string;
  dimensions: GscDimension[];
  /** Page size (default and max 25,000). */
  rowLimit?: number;
  /** Offset of the first row (default 0). Pagination continues from here. */
  startRow?: number;
  type?: "web" | "image" | "video" | "news" | "discover" | "googleNews";
  /** "final" (default) excludes the last ~2 days of still-changing data. */
  dataState?: "final" | "all";
}

export interface GscClientOptions {
  apiBase?: string;
  fetch?: typeof fetch;
  /** Retries for 429 / 5xx / network errors (default 3). */
  retries?: number;
  /** First backoff delay in ms (default 500, doubled per retry, capped at 30 s). */
  retryBaseMs?: number;
  /** Per-request timeout (default 60 s). */
  timeoutMs?: number;
  /** Safety cap on rows fetched by one querySearchAnalytics call (default 1,000,000). */
  maxRows?: number;
}

export class GscApiError extends Error {
  /** 401/403 are credential problems: retrying the same request cannot fix them. */
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | null,
  ) {
    super(message);
    this.name = "GscApiError";
    this.retryable = status === 0 || status === 429 || status >= 500;
  }
}

export function gscApiBase(override?: string): string {
  return (override ?? process.env.GSC_API_BASE ?? DEFAULT_GSC_API_BASE).replace(/\/+$/, "");
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface GoogleErrorBody {
  error?: { code?: number; message?: string; status?: string; errors?: { reason?: string; message?: string }[] } | string;
  error_description?: string;
}

async function errorFrom(res: Response, what: string): Promise<GscApiError> {
  let reason: string | null = null;
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as GoogleErrorBody;
    if (body.error && typeof body.error === "object") {
      reason = body.error.errors?.[0]?.reason ?? body.error.status ?? null;
      message = body.error.message ?? message;
    } else if (typeof body.error === "string") {
      reason = body.error;
      message = body.error_description ?? body.error;
    }
  } catch {
    // non-JSON error body: keep the status text
  }
  return new GscApiError(`${what} failed: ${res.status} ${message}`, res.status, reason);
}

async function gscRequest<T>(
  accessToken: string,
  method: "GET" | "POST",
  url: string,
  body: unknown,
  what: string,
  opts: GscClientOptions,
): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  const retries = opts.retries ?? 3;
  const base = opts.retryBaseMs ?? 500;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
    } catch (err) {
      if (attempt >= retries) {
        throw new GscApiError(`${what} failed: network error: ${err instanceof Error ? err.message : String(err)}`, 0, "network");
      }
      await sleep(Math.min(30_000, base * 2 ** attempt));
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    if (RETRY_STATUSES.has(res.status) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => undefined);
      await sleep(Math.min(30_000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : base * 2 ** attempt));
      continue;
    }
    throw await errorFrom(res, what);
  }
}

/** sites.list: properties the token can read (unverified entries included; callers filter on permissionLevel). */
export async function listSites(
  accessToken: string,
  opts: GscClientOptions = {},
): Promise<{ siteUrl: string; permissionLevel: string }[]> {
  const body = await gscRequest<{ siteEntry?: { siteUrl?: string; permissionLevel?: string }[] }>(
    accessToken,
    "GET",
    `${gscApiBase(opts.apiBase)}/sites`,
    undefined,
    "GSC sites.list",
    opts,
  );
  return (body.siteEntry ?? [])
    .filter((s): s is { siteUrl: string; permissionLevel?: string } => typeof s.siteUrl === "string")
    .map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel ?? "siteUnverifiedUser" }));
}

/**
 * searchanalytics.query with pagination: requests pages of `rowLimit` rows (max 25,000) from `startRow` until a short
 * page comes back. Rows are returned in API order; `keys` follow `req.dimensions`.
 */
export async function querySearchAnalytics(
  accessToken: string,
  property: string,
  req: SearchAnalyticsRequest,
  opts: GscClientOptions = {},
): Promise<GscApiRow[]> {
  const pageSize = Math.max(1, Math.min(GSC_MAX_ROW_LIMIT, req.rowLimit ?? GSC_MAX_ROW_LIMIT));
  const maxRows = opts.maxRows ?? 1_000_000;
  const url = `${gscApiBase(opts.apiBase)}/sites/${encodeURIComponent(property)}/searchAnalytics/query`;
  const out: GscApiRow[] = [];
  let startRow = req.startRow ?? 0;
  for (;;) {
    const body = await gscRequest<{ rows?: Partial<GscApiRow>[] }>(
      accessToken,
      "POST",
      url,
      {
        startDate: req.startDate,
        endDate: req.endDate,
        dimensions: req.dimensions,
        type: req.type ?? "web",
        dataState: req.dataState ?? "final",
        rowLimit: pageSize,
        startRow,
      },
      "GSC searchanalytics.query",
      opts,
    );
    const rows = body.rows ?? [];
    for (const r of rows) {
      out.push({
        keys: Array.isArray(r.keys) ? r.keys.map(String) : [],
        clicks: Number(r.clicks ?? 0),
        impressions: Number(r.impressions ?? 0),
        ctr: Number(r.ctr ?? 0),
        position: Number(r.position ?? 0),
      });
    }
    if (out.length > maxRows || (out.length === maxRows && rows.length === pageSize)) {
      throw new GscApiError("Search Console row limit reached before pagination finished. The previous sync is unchanged.", 413, "row_limit");
    }
    if (rows.length < pageSize) break;
    startRow += rows.length;
  }
  return out;
}
