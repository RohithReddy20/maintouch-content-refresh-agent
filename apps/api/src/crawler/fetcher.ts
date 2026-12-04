import { crawlDelayMs, isAllowed, parseRobots, type Robots } from "./robots.js";

/** Identifies the agent honestly; carries no user/personal information. */
export const CRAWLER_USER_AGENT = "MaintouchRefreshAgent/0.1 (content-refresh eval; respectful crawler)";

export interface FetchResult {
  /** URL requested. */
  url: string;
  /** URL after redirects. */
  finalUrl: string;
  status: number;
  ok: boolean;
  contentType: string;
  body: string;
  /** Raw response size in bytes. */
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
  /** Upper bound for a server-supplied Retry-After (default 30s). */
  maxRetryAfterMs?: number;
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

/**
 * Serial, rate-limited, robots-aware HTTP fetcher.
 * Exactly one request is in flight at a time (calls are queued), with ≥ minDelayMs between requests
 * (raised to the site's Crawl-delay when robots.txt declares one).
 */
export class PoliteFetcher {
  readonly userAgent: string;
  private minDelayMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestEnd = 0;
  private robotsByOrigin = new Map<string, Promise<Robots | null>>();

  constructor(opts: PoliteFetcherOptions = {}) {
    this.userAgent = opts.userAgent ?? CRAWLER_USER_AGENT;
    this.minDelayMs = opts.minDelayMs ?? 750;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  get delayMs(): number {
    return this.minDelayMs;
  }

  /**
   * Load robots.txt for `origin`. 4xx → no restrictions (RFC 9309 §2.3.1.3);
   * 5xx/network failure after retries → throws (treat as complete disallow).
   */
  async loadRobots(origin: string): Promise<Robots | null> {
    const key = new URL(origin).origin;
    let pending = this.robotsByOrigin.get(key);
    if (!pending) {
      pending = this.fetchRobots(key);
      this.robotsByOrigin.set(key, pending);
    }
    return pending;
  }

  private async fetchRobots(origin: string): Promise<Robots | null> {
    const res = await this.enqueue(() => this.fetchWithRetry(`${origin}/robots.txt`));
    if (res.status >= 200 && res.status < 300) {
      const robots = parseRobots(res.body);
      const cd = crawlDelayMs(robots, this.userAgent);
      if (cd !== null && cd > this.minDelayMs) {
        this.log(`robots.txt Crawl-delay ${cd}ms > ${this.minDelayMs}ms; slowing down`);
        this.minDelayMs = cd;
      }
      return robots;
    }
    if (res.status >= 500) {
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
    await this.assertAllowed(url);
    return this.enqueue(() => this.fetchWithRetry(url));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async waitForSlot(): Promise<void> {
    if (this.lastRequestEnd === 0) return;
    const wait = this.lastRequestEnd + this.minDelayMs - this.now();
    if (wait > 0) await this.sleep(wait);
  }

  private async fetchWithRetry(url: string): Promise<FetchResult> {
    const started = this.now();
    let attempt = 0;
    let lastError: unknown = null;
    for (;;) {
      attempt += 1;
      await this.waitForSlot();
      let retryAfter: number | null = null;
      try {
        const res = await this.fetchImpl(url, {
          method: "GET",
          redirect: "follow",
          headers: {
            "User-Agent": this.userAgent,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const buf = new Uint8Array(await res.arrayBuffer());
        this.lastRequestEnd = this.now();
        const result: FetchResult = {
          url,
          finalUrl: res.url || url,
          status: res.status,
          ok: res.ok,
          contentType: res.headers.get("content-type") ?? "",
          body: new TextDecoder("utf-8").decode(buf),
          bytes: buf.byteLength,
          attempts: attempt,
          durationMs: this.now() - started,
        };
        if (!isRetryableStatus(res.status) || attempt > this.maxRetries) return result;
        retryAfter = parseRetryAfter(res.headers.get("retry-after"), this.now());
        lastError = new FetchFailedError(url, res.status, `HTTP ${res.status}`);
      } catch (err) {
        this.lastRequestEnd = this.now();
        lastError = err;
        if (attempt > this.maxRetries) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new FetchFailedError(url, null, `network error after ${attempt} attempts: ${msg}`);
        }
      }
      const backoff = this.backoffBaseMs * 2 ** (attempt - 1);
      const delay = Math.min(Math.max(backoff, retryAfter ?? 0), Math.max(backoff, this.maxRetryAfterMs));
      const why = lastError instanceof Error ? lastError.message : String(lastError);
      this.log(`retry ${attempt}/${this.maxRetries} for ${url} in ${delay}ms (${why})`);
      await this.sleep(delay);
    }
  }
}
