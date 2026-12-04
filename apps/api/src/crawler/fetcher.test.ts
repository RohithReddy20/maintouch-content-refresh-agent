import { describe, expect, it } from "vitest";
import { CRAWLER_USER_AGENT, PoliteFetcher, RobotsDisallowedError, type FetchLike } from "./fetcher.js";

interface Call {
  url: string;
  at: number;
  headers: Record<string, string>;
}

/** Fake clock + fake network: every request advances time by 100ms; sleep advances time instantly. */
function harness(responder: (url: string, n: number) => Response | Error) {
  let now = 1_000_000;
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const counts = new Map<string, number>();
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, at: now, headers: { ...(init.headers as Record<string, string>) } });
    now += 100;
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    const r = responder(url, n);
    if (r instanceof Error) throw r;
    return r;
  };
  const fetcher = new PoliteFetcher({
    fetchImpl,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  return { fetcher, calls, sleeps };
}

const ROBOTS = "User-agent: *\nAllow: /\nDisallow: /proposals/\n";
const html = (body = "<html><body>ok</body></html>", status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });

describe("PoliteFetcher", () => {
  it("sends only the crawler UA/Accept headers and waits ≥750ms between requests", async () => {
    const { fetcher, calls } = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html()));
    await fetcher.fetch("https://maintouch.com/a");
    await fetcher.fetch("https://maintouch.com/b");
    expect(calls.map((c) => c.url)).toEqual([
      "https://maintouch.com/robots.txt",
      "https://maintouch.com/a",
      "https://maintouch.com/b",
    ]);
    expect(Object.keys(calls[1]!.headers).sort()).toEqual(["Accept", "User-Agent"]);
    expect(calls[1]!.headers["User-Agent"]).toBe(CRAWLER_USER_AGENT);
    for (let i = 1; i < calls.length; i++) {
      // previous request ended 100ms after it started; next must start ≥ 750ms after that end
      expect(calls[i]!.at - (calls[i - 1]!.at + 100)).toBeGreaterThanOrEqual(750);
    }
  });

  it("serializes concurrent callers (one request in flight at a time)", async () => {
    const { fetcher, calls } = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html()));
    await Promise.all(["x", "y", "z"].map((p) => fetcher.fetch(`https://maintouch.com/${p}`)));
    const starts = calls.map((c) => c.at);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(850);
  });

  it("refuses robots-disallowed URLs without requesting them", async () => {
    const { fetcher, calls } = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html()));
    await expect(fetcher.fetch("https://maintouch.com/proposals/acme")).rejects.toBeInstanceOf(RobotsDisallowedError);
    expect(await fetcher.isAllowed("https://maintouch.com/blogs/x")).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(["https://maintouch.com/robots.txt"]);
  });

  it("retries 429/5xx with exponential backoff (honouring Retry-After) and records status + bytes", async () => {
    const { fetcher, sleeps } = harness((url, n) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (n === 1) return html("busy", 503);
      if (n === 2) return html("slow down", 429, { "retry-after": "5" });
      return html("<p>héllo</p>");
    });
    const res = await fetcher.fetch("https://maintouch.com/page");
    expect(res.status).toBe(200);
    expect(res.attempts).toBe(3);
    expect(res.bytes).toBe(new TextEncoder().encode("<p>héllo</p>").byteLength);
    expect(res.body).toBe("<p>héllo</p>");
    expect(sleeps).toContain(1000); // 1st backoff
    expect(sleeps).toContain(5000); // Retry-After beats the 2s backoff
  });

  it("gives up after 3 retries and returns the last error response", async () => {
    const { fetcher, calls } = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html("down", 502)));
    const res = await fetcher.fetch("https://maintouch.com/down");
    expect(res.status).toBe(502);
    expect(res.attempts).toBe(4);
    expect(calls.filter((c) => c.url.endsWith("/down"))).toHaveLength(4);
  });

  it("does not retry 404s and fails closed when robots.txt is unreachable", async () => {
    const a = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html("missing", 404)));
    expect((await a.fetcher.fetch("https://maintouch.com/missing")).attempts).toBe(1);
    const b = harness(() => new Response("oops", { status: 500 }));
    await expect(b.fetcher.fetch("https://maintouch.com/x")).rejects.toThrow(/robots\.txt unreachable/);
  });
});
