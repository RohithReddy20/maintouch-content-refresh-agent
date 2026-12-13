import { MIMEType } from "node:util";
import { decodeBuffer } from "encoding-sniffer";
import { crawlDelayMs, isAllowed, parseRobots, type Robots } from "./robots.js";
import { publicFetch } from "./transport.js";
import { gunzipSync } from "node:zlib";
import { isSameCrawlSite, validatePublicUrl } from "./public-url.js";

/** Identifies the agent honestly; carries no user/personal information. */
export const CRAWLER_USER_AGENT = "ContentRefreshAgent/0.2 (respectful content crawler)";

export interface FetchResult {
  /** URL requested. */
  url: string;
  /** URL after redirects. */
  finalUrl: string;
  status: number;
  ok: boolean;
  contentType: string;
  body: string;
  /** Decoded response size in bytes. */
  bytes: number;
  attempts: number;
  durationMs: number;
}

export class RobotsDisallowedError extends Error {
  constructor(readonly url: string) {
    super(`robots.txt disallows ${url}`);
    this.name = "RobotsDisallowedError";
  }
}

export class FetchFailedError extends Error {
  constructor(
    readonly url: string,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "FetchFailedError";
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface PoliteFetcherOptions {
  userAgent?: string;
  /** Minimum gap between the end of one request and the start of the next (default 750ms). */
  minDelayMs?: number;
  /** Per-attempt timeout (default 20s). */
  timeoutMs?: number;
  /** Retries after the first attempt for 429/5xx/network errors (default 3). */
  maxRetries?: number;
  /** Base for exponential backoff: base * 2^(attempt-1) (default 1000ms). */
  backoffBaseMs?: number;
  /** Longest server-requested Retry-After the worker will wait (default 30s). Longer requests defer the origin. */
  maxRetryAfterMs?: number;
  /** Stop oversized HTML/sitemap responses while streaming (default 5 MiB). */
  maxResponseBytes?: number;
  /** Decline to crawl when a server requests a longer delay (default 30s). */
  maxCrawlDelayMs?: number;
  /** Maximum HTTP redirects per URL (default 5). */
  maxRedirects?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

interface FetchedHop {
  response: FetchResult;
  location: string | null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readBoundedBody(res: Response, url: string, limit: number): Promise<Buffer> {
  const tooLarge = () => new FetchFailedError(url, res.status, `response exceeds ${limit} bytes`);
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = Buffer.concat(chunks, bytes);
  // Sitemap indexes commonly point to gzip files served as ordinary downloads.
  if (data[0] === 0x1f && data[1] === 0x8b &&
      (/\.gz$/i.test(new URL(url).pathname) || /(?:gzip|x-gzip)/i.test(res.headers.get("content-type") || ""))) {
    try {
      return gunzipSync(data, { maxOutputLength: limit });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
      throw new FetchFailedError(url, res.status, "invalid gzip document");
    }
  }
  return data;
}

/** HTML and XML can declare their encoding in a BOM, Content-Type or in the document itself. */
function decodeDocument(data: Buffer, contentType: string, url: string): string {
  if (!data.length) return "";
  if (!/html|xml/i.test(contentType) && !/\.xml(?:\.gz)?$/i.test(new URL(url).pathname)) return data.toString("utf8");
  let charset: string | null = null;
  try { charset = new MIMEType(contentType).params.get("charset"); }
  catch { /* Some servers omit Content-Type or send a malformed parameter. */ }
  return decodeBuffer(data, { defaultEncoding: "utf8", transportLayerEncodingLabel: charset ?? undefined });
}

/**
 * Serial, rate-limited, robots-aware HTTP fetcher.
 * Exactly one request is in flight at a time (calls are queued), with ≥ minDelayMs between requests
 * (raised to the site's Crawl-delay when robots.txt declares one).
 */
export class PoliteFetcher {
  readonly userAgent: string;
  private readonly minDelayMs: number;
  private readonly maxCrawlDelayMs: number;
  private readonly delays = new Map<string, number>();
  private readonly lastEndByOrigin = new Map<string, number>();
  private readonly retryAtByOrigin = new Map<string, number>();
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxRedirects: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestEnd = 0;
  private robotsByOrigin = new Map<string, { result: Promise<Robots | null>; expires: number }>();

  constructor(opts: PoliteFetcherOptions = {}) {
    this.userAgent = opts.userAgent ?? CRAWLER_USER_AGENT;
    this.minDelayMs = opts.minDelayMs ?? 750;
    this.maxCrawlDelayMs = opts.maxCrawlDelayMs ?? 30_000;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 30_000;
    this.maxResponseBytes = opts.maxResponseBytes ?? 5 * 1024 * 1024;
    this.maxRedirects = opts.maxRedirects ?? 5;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => publicFetch(input, init, this.maxResponseBytes));
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  get delayMs(): number {
    return Math.max(this.minDelayMs, ...this.delays.values());
  }

  /**
   * Load robots.txt for `origin`. 4xx → no restrictions (RFC 9309 §2.3.1.3);
   * 5xx/network failure after retries → throws (treat as complete disallow).
   */
  async loadRobots(origin: string): Promise<Robots | null> {
    const key = new URL(origin).origin;
    const cached = this.robotsByOrigin.get(key);
    if (cached && cached.expires > this.now()) return cached.result;
    const result = this.fetchRobots(key);
    this.robotsByOrigin.set(key, { result, expires: this.now() + 24 * 60 * 60_000 });
    // A temporary robots failure must not poison every later retry in this worker.
    void result.catch(() => {
      if (this.robotsByOrigin.get(key)?.result === result) this.robotsByOrigin.delete(key);
    });
    return result;
  }

  private async fetchRobots(origin: string): Promise<Robots | null> {
    const res = await this.followRedirects(`${origin}/robots.txt`, true);
    if (res.status >= 200 && res.status < 300) {
      const robots = parseRobots(res.body);
      const cd = crawlDelayMs(robots, this.userAgent);
      if (cd !== null && cd > this.maxCrawlDelayMs) {
        throw new FetchFailedError(res.url, res.status, "robots.txt requests a longer Crawl-delay than this worker supports");
      }
      this.delays.delete(origin);
      if (cd !== null && cd > this.minDelayMs) {
        this.log(`robots.txt requests a ${cd}ms crawl delay for ${origin}`);
        this.delays.set(origin, cd);
      }
      return robots;
    }
    if (res.status === 429 || res.status >= 500) {
      throw new FetchFailedError(res.url, res.status, `robots.txt unreachable (HTTP ${res.status}); refusing to crawl`);
    }
    return null; // 4xx: no robots.txt → no restrictions
  }

  /** Throws RobotsDisallowedError when robots.txt (loaded on first use per origin) disallows the URL. */
  async assertAllowed(url: string): Promise<void> {
    const u = new URL(url);
    const robots = await this.loadRobots(u.origin);
    if (robots && !isAllowed(robots, this.userAgent, `${u.pathname}${u.search}`)) throw new RobotsDisallowedError(url);
  }

  async isAllowed(url: string): Promise<boolean> {
    try {
      await this.assertAllowed(url);
      return true;
    } catch (err) {
      if (err instanceof RobotsDisallowedError) return false;
      throw err;
    }
  }

  /**
   * Fetch a URL politely. Returns the final response (including non-2xx after retries are exhausted);
   * throws FetchFailedError only for network-level failures after all retries, RobotsDisallowedError when blocked.
   */
  async fetch(url: string): Promise<FetchResult> {
    return this.followRedirects(url, false);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Resolve robots outside the serialized network queue. Redirects may introduce a new origin. */
  private async followRedirects(url: string, fetchingRobots: boolean): Promise<FetchResult> {
    const started = this.now();
    let current = url;
    let attempts = 0;
    for (let redirects = 0; ; redirects++) {
      if (!fetchingRobots) await this.assertAllowed(current);
      const { response, location } = await this.enqueue(() => this.fetchWithRetry(current));
      attempts += response.attempts;
      if (!REDIRECT_STATUSES.has(response.status)) {
        return { ...response, url, attempts, durationMs: this.now() - started };
      }
      if (!location) throw new FetchFailedError(current, response.status, "redirect has no Location header");
      if (redirects >= this.maxRedirects) throw new FetchFailedError(current, response.status, "too many redirects");
      const next = validatePublicUrl(new URL(location, current).href);
      if (!isSameCrawlSite(next.href, current)) {
        throw new FetchFailedError(current, response.status, "refusing an off-site or HTTPS-downgrade redirect");
      }
      current = next.href;
    }
  }

  private async waitForSlot(origin: string): Promise<void> {
    const gap = this.delays.get(origin) ?? this.minDelayMs;
    const retryAt = this.retryAtByOrigin.get(origin) ?? 0;
    if (retryAt - this.now() > this.maxRetryAfterMs) {
      throw new FetchFailedError(origin, null, "site requested a longer Retry-After than this worker can wait");
    }
    const earliest = Math.max(retryAt, this.lastRequestEnd + this.minDelayMs, (this.lastEndByOrigin.get(origin) ?? 0) + gap);
    const wait = earliest - this.now();
    if (this.lastRequestEnd && wait > 0) await this.sleep(wait);
  }

  private async fetchWithRetry(url: string): Promise<FetchedHop> {
    const started = this.now();
    const origin = new URL(url).origin;
    for (let attempt = 1; ; attempt++) {
      await this.waitForSlot(origin);
      let retryAfter: number | null = null;
      let why: string;
      try {
        const res = await this.fetchImpl(url, {
          method: "GET", redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            "User-Agent": this.userAgent,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
          },
        });
        const redirect = REDIRECT_STATUSES.has(res.status);
        if (isRetryableStatus(res.status)) {
          retryAfter = parseRetryAfter(res.headers.get("retry-after"), this.now());
          if (retryAfter !== null) this.retryAtByOrigin.set(origin, this.now() + retryAfter);
        }
        // Return the status immediately when the server asks for a long pause. Do not retry early.
        const retry = isRetryableStatus(res.status) && attempt <= this.maxRetries && (retryAfter ?? 0) <= this.maxRetryAfterMs;
        let bytes: Buffer = Buffer.alloc(0);
        if (redirect || retry) await res.body?.cancel();
        else bytes = await readBoundedBody(res, url, this.maxResponseBytes);
        if (!retry) {
          const contentType = res.headers.get("content-type") ?? "";
          const response = {
            url, finalUrl: res.url || url, status: res.status, ok: res.ok,
            contentType, body: decodeDocument(bytes, contentType, url), bytes: bytes.length,
            attempts: attempt, durationMs: this.now() - started,
          };
          return { response, location: res.headers.get("location") };
        }
        why = `HTTP ${res.status}`;
      } catch (err) {
        if (err instanceof FetchFailedError) throw err;
        why = err instanceof Error ? err.message : String(err);
        if (attempt > this.maxRetries) throw new FetchFailedError(url, null, `network error after ${attempt} attempts: ${why}`);
      } finally {
        this.lastRequestEnd = this.now();
        this.lastEndByOrigin.set(origin, this.lastRequestEnd);
      }
      const backoff = this.backoffBaseMs * 2 ** (attempt - 1);
      const delay = Math.max(backoff, retryAfter ?? 0);
      this.log(`retry ${attempt}/${this.maxRetries} for ${url} in ${delay}ms (${why})`);
      await this.sleep(delay);
    }
  }
}
