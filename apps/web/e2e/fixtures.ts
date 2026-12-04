/**
 * `test` with a browser guard that FAILS the test on:
 *   - any console.error,
 *   - any uncaught page error,
 *   - any /api/ response with status >= 400 that the test did not declare as expected,
 *   - (opt-in) any mutating /api/ request the test forbids: all of them (`readOnlyApi`) or those naming a
 *     protected id (`protectedIds`). Those requests are aborted in the browser before they leave it.
 *
 * Expected API errors: `test.use({ expectedApiErrors: [...] })` per file/describe, or `guard.expectApiError(...)`
 * inside a test (may be called after the response arrived). Chrome's matching "Failed to load resource" console
 * error is expected along with it.
 *
 * The guard also records every SSE envelope the page's EventSource receives (`guard.sseEvents()`), so a test can
 * prove the UI was told about a state change over the live stream. Everything collected is attached to the report
 * as `browser-diagnostics.json`.
 */
import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";

export { expect };

export interface ExpectedApiError {
  status: number;
  /** Matched against the full request URL; any URL when omitted. */
  url?: RegExp;
  method?: string;
  /** Why it is expected (goes to the report). */
  reason?: string;
}

interface ConsoleRecord {
  type: string;
  text: string;
  url: string | null;
}

interface ApiErrorRecord {
  method: string;
  url: string;
  status: number;
  body: string | null;
}

interface BlockedRecord {
  method: string;
  url: string;
  why: string;
}

export interface SseRecord {
  type: string;
  runId?: string;
  from?: string;
  to?: string;
  status?: string;
  [k: string]: unknown;
}

declare global {
  interface Window {
    __e2eSse?: SseRecord[];
  }
}

const LIVE_EVENT_TYPES = [
  "run.created",
  "run.state",
  "run.step",
  "hunk.reviewed",
  "publication",
  "rollback",
  "rule.proposed",
  "rule.decided",
  "crawl",
  "job",
  "health",
];

const FAILED_RESOURCE = /^Failed to load resource: the server responded with a status of (\d{3})/;
const isApiUrl = (url: string) => {
  try {
    return new URL(url).pathname.startsWith("/api/");
  } catch {
    return false;
  }
};

export class BrowserGuard {
  readonly console: ConsoleRecord[] = [];
  readonly pageErrors: { message: string; stack: string | null }[] = [];
  readonly apiErrors: ApiErrorRecord[] = [];
  readonly blocked: BlockedRecord[] = [];
  readonly requestFailures: { method: string; url: string; failure: string | null }[] = [];
  readonly #expected: ExpectedApiError[];
  #page: Page | null = null;
  #sse: SseRecord[] = [];
  #acknowledged = new WeakSet<object>();
  #acknowledgedText: string[] = [];
  #pending: Promise<unknown>[] = [];

  constructor(expected: readonly ExpectedApiError[] = []) {
    this.#expected = [...expected];
  }

  /** Declare an API error status this test expects (may be called after the response arrived). */
  expectApiError(e: ExpectedApiError): void {
    this.#expected.push(e);
  }

  async attach(page: Page, opts: { readOnlyApi: boolean; protectedIds: readonly string[] }): Promise<void> {
    this.#page = page;
    page.on("console", (msg) => {
      this.console.push({ type: msg.type(), text: msg.text(), url: msg.location().url || null });
    });
    page.on("pageerror", (err) => {
      this.pageErrors.push({ message: err.message, stack: err.stack ?? null });
    });
    page.on("response", async (res) => {
      if (res.status() < 400 || !isApiUrl(res.url())) return;
      const rec: ApiErrorRecord = { method: res.request().method(), url: res.url(), status: res.status(), body: null };
      this.apiErrors.push(rec);
      const read = res.text().then((t) => (rec.body = t.slice(0, 2000)), () => null);
      this.#pending.push(read);
      await read;
    });
    page.on("requestfailed", (req) => {
      this.requestFailures.push({ method: req.method(), url: req.url(), failure: req.failure()?.errorText ?? null });
    });
    if (opts.readOnlyApi || opts.protectedIds.length) {
      const ids = opts.protectedIds.map((id) => id.toLowerCase());
      await page.route(
        (url) => url.pathname.startsWith("/api/") && !url.pathname.endsWith("/events"),
        async (route) => {
          const req = route.request();
          const method = req.method();
          if (method === "GET" || method === "HEAD" || method === "OPTIONS") return route.fallback();
          const url = req.url().toLowerCase();
          const hit = ids.find((id) => url.includes(id));
          if (opts.readOnlyApi || hit) {
            this.blocked.push({ method, url: req.url(), why: opts.readOnlyApi ? "read-only spec" : `names protected id ${hit}` });
            return route.abort("blockedbyclient");
          }
          return route.fallback();
        },
      );
    }
    // Record every SSE envelope the app's EventSource receives (before any app code runs).
    await page.addInitScript((types: string[]) => {
      const w = window as Window;
      w.__e2eSse = [];
      const Native = window.EventSource;
      if (!Native) return;
      class RecordingEventSource extends Native {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          for (const t of types) {
            this.addEventListener(t, (ev) => {
              try {
                w.__e2eSse?.push(JSON.parse((ev as MessageEvent<string>).data) as SseRecord);
              } catch {
                /* not JSON: not an envelope */
              }
            });
          }
        }
      }
      window.EventSource = RecordingEventSource;
    }, LIVE_EVENT_TYPES);
  }

  /** Let in-flight error-body reads finish (call before reporting). */
  async settle(): Promise<void> {
    await Promise.allSettled(this.#pending);
  }

  /** SSE envelopes received by the page so far. */
  async sseEvents(): Promise<SseRecord[]> {
    if (this.#page && !this.#page.isClosed()) {
      this.#sse = await this.#page.evaluate(() => window.__e2eSse ?? []).catch(() => this.#sse);
    }
    return this.#sse;
  }

  #isExpected(status: number, url: string, method: string | null): ExpectedApiError | undefined {
    return this.#expected.find((e) => e.status === status && (!e.url || e.url.test(url)) && (!e.method || !method || e.method === method));
  }

  /** Every recorded event that fails the test, keyed by the record (its text can still gain a response body). */
  #problemEntries(): { rec: object; text: string }[] {
    const out: { rec: object; text: string }[] = [];
    for (const c of this.console) {
      if (c.type !== "error") continue;
      const failed = FAILED_RESOURCE.exec(c.text);
      if (failed && c.url && isApiUrl(c.url) && this.#isExpected(Number(failed[1]), c.url, null)) continue;
      out.push({ rec: c, text: `console.error: ${c.text}${c.url ? ` (${c.url})` : ""}` });
    }
    for (const e of this.pageErrors) out.push({ rec: e, text: `pageerror: ${e.message}` });
    for (const r of this.apiErrors) {
      if (this.#isExpected(r.status, r.url, r.method)) continue;
      const u = new URL(r.url);
      out.push({ rec: r, text: `API ${r.method} ${u.pathname}${u.search} → HTTP ${r.status}: ${r.body?.slice(0, 300) ?? ""}` });
    }
    for (const b of this.blocked) out.push({ rec: b, text: `blocked mutating request ${b.method} ${b.url} (${b.why})` });
    return out.filter((p) => !this.#acknowledged.has(p.rec));
  }

  /** Everything that fails the test (excluding what `acknowledge()` marked as seen). */
  problems(): string[] {
    return this.#problemEntries().map((p) => p.text);
  }

  /** Mark the current problems as seen (only for tests that provoke them on purpose). */
  acknowledge(): string[] {
    const seen = this.#problemEntries();
    for (const p of seen) this.#acknowledged.add(p.rec);
    this.#acknowledgedText.push(...seen.map((p) => p.text));
    return seen.map((p) => p.text);
  }

  report() {
    return {
      problems: this.problems(),
      acknowledged: this.#acknowledgedText,
      expectedApiErrors: this.#expected.map((e) => ({ ...e, url: e.url?.source ?? null })),
      apiErrors: this.apiErrors.map((r) => ({ ...r, expected: !!this.#isExpected(r.status, r.url, r.method) })),
      blockedRequests: this.blocked,
      console: this.console,
      pageErrors: this.pageErrors,
      requestFailures: this.requestFailures,
      sseEvents: this.#sse,
    };
  }
}

interface GuardOptions {
  /** API error statuses this file/describe expects. */
  expectedApiErrors: ExpectedApiError[];
  /** Abort (and fail on) every non-GET /api/ request. */
  readOnlyApi: boolean;
  /** Abort (and fail on) every non-GET /api/ request whose URL names one of these ids. */
  protectedIds: string[];
}

export const test = base.extend<GuardOptions & { guard: BrowserGuard }>({
  expectedApiErrors: [[], { option: true }],
  readOnlyApi: [false, { option: true }],
  protectedIds: [[], { option: true }],
  guard: [
    async ({ page, expectedApiErrors, readOnlyApi, protectedIds }, use, testInfo) => {
      const guard = new BrowserGuard(expectedApiErrors);
      await guard.attach(page, { readOnlyApi, protectedIds });
      await use(guard);
      await guard.settle();
      await guard.sseEvents();
      const report = guard.report();
      await testInfo.attach("browser-diagnostics.json", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
      if (report.problems.length) {
        throw new Error(`browser guard: ${report.problems.length} problem(s)\n  - ${report.problems.join("\n  - ")}`);
      }
    },
    { auto: true },
  ],
});

/** Wait for a view's root and a live SSE connection. */
export async function openView(page: Page, view: "inbox" | "brand" | "runs" | "aeo" | "evals", workspaceId: string, extra = ""): Promise<void> {
  await page.goto(`/#/${view}?ws=${workspaceId}${extra}`);
  await expect(page.getByTestId(`view-${view}`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("sse-status")).toHaveAttribute("data-state", "live", { timeout: 20_000 });
}

/** GET /api/… through the web server's proxy (not observed by the browser guard). */
export async function apiGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.status(), `GET /api${path}: ${await res.text().catch(() => "")}`).toBe(200);
  return (await res.json()) as T;
}
