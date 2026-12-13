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
  it("checks redirect targets and does not contact another site or a private address", async () => {
    for (const target of ["http://127.0.0.1/secret", "https://other.example.com/page", "http://example.com/page"]) {
      const { fetcher, calls } = harness((url) => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
        new Response(null, { status: 302, headers: { location: target } }));
      await expect(fetcher.fetch("https://example.com/page")).rejects.toThrow();
      expect(calls.some((c) => c.url === target)).toBe(false);
    }
  });

  it("follows a same-origin redirect while checking robots on the destination", async () => {
    const { fetcher, calls } = harness((url) => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
      url.endsWith("/old") ? new Response(null, { status: 301, headers: { location: "/new" } }) : html("moved"));
    const result = await fetcher.fetch("https://example.com/old");
    expect(result.finalUrl).toBe("https://example.com/new");
    expect(result.body).toBe("moved");
    expect(calls).toHaveLength(3);
    const blocked = harness((url) => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
      new Response(null, { status: 302, headers: { location: "/proposals/secret" } }));
    await expect(blocked.fetcher.fetch("https://example.com/old")).rejects.toBeInstanceOf(RobotsDisallowedError);
    expect(blocked.calls).toHaveLength(2);
  });

  it("bounds response bodies even without a Content-Length header", async () => {
    let calls = 0;
    const fetcher = new PoliteFetcher({ minDelayMs: 0, maxResponseBytes: 16, fetchImpl: async (url) => {
      calls++;
      return url.endsWith("/robots.txt") ? new Response(null, { status: 404 }) : new Response("x".repeat(17));
    } });
    await expect(fetcher.fetch("https://example.com/page")).rejects.toThrow(/exceeds 16 bytes/);
    expect(calls).toBe(2);
  });

  it("fails closed on robots rate limits and can recover after a temporary robots failure", async () => {
    let available = false;
    const fetcher = new PoliteFetcher({ minDelayMs: 0, maxRetries: 0, fetchImpl: async (url) =>
      url.endsWith("/robots.txt") ? new Response(null, { status: available ? 404 : 429 }) : html() });
    await expect(fetcher.fetch("https://example.com/page")).rejects.toThrow(/robots.txt unreachable/);
    available = true;
    expect((await fetcher.fetch("https://example.com/page")).status).toBe(200);
  });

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

  it("honors a long Retry-After without occupying the queue or contacting the origin again early", async () => {
    const { fetcher, calls, sleeps } = harness(url => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
      new Response("busy", { status: 429, headers: { "retry-after": "86400" } }));
    expect((await fetcher.fetch("https://example.com/one")).status).toBe(429);
    await expect(fetcher.fetch("https://example.com/two")).rejects.toThrow(/Retry-After/);
    expect(calls.map(call => new URL(call.url).pathname)).toEqual(["/robots.txt", "/one"]);
    expect(sleeps.every(ms => ms < 1000)).toBe(true);
  });

  it("does not retry 404s and fails closed when robots.txt is unreachable", async () => {
    const a = harness((url) => (url.endsWith("/robots.txt") ? new Response(ROBOTS) : html("missing", 404)));
    expect((await a.fetcher.fetch("https://maintouch.com/missing")).attempts).toBe(1);
    const b = harness(() => new Response("oops", { status: 500 }));
    await expect(b.fetcher.fetch("https://maintouch.com/x")).rejects.toThrow(/robots\.txt unreachable/);
  });
});

describe("redirected origins", () => {
  it("honors, caches and coalesces the new origin's robots rules and crawl delay", async () => {
    const source = "http://example.com";
    const destination = "https://www.example.com";
    const { fetcher, calls } = harness(url => {
      const u = new URL(url);
      if (u.pathname === "/robots.txt") {
        return new Response(u.origin === source ? ROBOTS : "User-agent: *\nCrawl-delay: 2\nDisallow: /private\n");
      }
      if (u.origin === source) return new Response(null, { status: 301, headers: { location: destination + u.pathname } });
      return html("ok");
    });
    const results = await Promise.all([fetcher.fetch(source + "/a"), fetcher.fetch(source + "/b")]);
    expect(results.map(r => r.finalUrl)).toEqual([destination + "/a", destination + "/b"]);
    expect(calls.filter(c => c.url === destination + "/robots.txt")).toHaveLength(1);
    const dest = calls.filter(c => c.url.startsWith(destination));
    for (let i = 1; i < dest.length; i++) {
      expect(dest[i]!.at - dest[i - 1]!.at).toBeGreaterThanOrEqual(2100);
    }
    await expect(fetcher.fetch(source + "/private")).rejects.toBeInstanceOf(RobotsDisallowedError);
    expect(calls.map(c => c.url)).not.toContain(destination + "/private");
  });

  it("declines a crawl when the site's requested delay exceeds the supported limit", async () => {
    const { fetcher, calls } = harness(() => new Response("User-agent: *\nCrawl-delay: 120\n"));
    await expect(fetcher.fetch("https://example.com/a")).rejects.toThrow(/longer Crawl-delay/);
    expect(calls).toHaveLength(1);
  });

  it("preserves the port and refuses a downgrade later in an HTTP-to-HTTPS chain", async () => {
    const { fetcher, calls } = harness(url => {
      const u = new URL(url);
      if (u.pathname === "/robots.txt") return new Response(null, { status: 404 });
      const location = u.pathname === "/port" ? "https://example.com:8443/other" :
        u.protocol === "http:" ? "https://example.com/next" : "http://example.com/end";
      return new Response(null, { status: 302, headers: { location } });
    });
    await expect(fetcher.fetch("https://example.com/port")).rejects.toThrow(/redirect/);
    await expect(fetcher.fetch("http://example.com/start")).rejects.toThrow(/redirect/);
    expect(calls.map(c => c.url)).not.toContain("http://example.com/end");
    expect(calls.some(c => c.url.includes(":8443"))).toBe(false);
  });
});

describe("document encodings", () => {
  it.each([
    ["text/html; charset=iso-8859-1", "<p>Café, André</p>"],
    ["text/html", '<meta charset="windows-1252"><p>Café, André</p>'],
    ["application/xml", '<?xml version="1.0" encoding="iso-8859-1"?><url>Café</url>'],
  ])("decodes the original bytes using declared transport or document encoding", async (contentType, source) => {
    const bytes = Uint8Array.from(Buffer.from(source!, "latin1"));
    const { fetcher } = harness(url => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
      new Response(bytes, { headers: { "content-type": contentType! } }));
    const result = await fetcher.fetch("https://example.com/page");
    expect(result.body).toBe(source);
    expect(result.bytes).toBe(bytes.length);
  });

  it("gives the UTF-8 BOM precedence over an incorrect legacy HTTP charset", async () => {
    const bytes = Uint8Array.from(Buffer.from("\ufeff<p>東京</p>"));
    const { fetcher } = harness(url => url.endsWith("/robots.txt") ? new Response(ROBOTS) :
      new Response(bytes, { headers: { "content-type": "text/html; charset=windows-1252" } }));
    expect((await fetcher.fetch("https://example.com/page")).body).toBe("<p>東京</p>");
  });
});
