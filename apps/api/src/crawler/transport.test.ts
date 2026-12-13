import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "node:https";
import { resolvePublicUrl } from "./public-url.js";
import { publicFetch } from "./transport.js";

vi.mock("node:https", () => ({ request: vi.fn() }));
vi.mock("./public-url.js", () => ({ resolvePublicUrl: vi.fn() }));

class RequestStub extends EventEmitter {
  constructor(private respond: () => void) { super(); }
  end() { queueMicrotask(this.respond); }
}

function upstream(statusCode: number, body?: Buffer, headers: Record<string, string> = {}) {
  const res = Object.assign(Readable.from(body ? [body] : []), { statusCode, headers });
  const addresses = [{ address: "93.184.215.14", family: 4 }];
  vi.mocked(resolvePublicUrl).mockResolvedValue({ url: new URL("https://example.com/page"), addresses });
  vi.mocked(request).mockImplementation(((_url: URL, _opts: unknown, receive: (r: typeof res) => void) =>
    new RequestStub(() => receive(res))) as unknown as typeof request);
  return { res, addresses };
}

afterEach(() => vi.resetAllMocks());

describe("pinned HTTP transport", () => {
  it("connects to the prevalidated addresses while preserving the original hostname", async () => {
    const { addresses } = upstream(200, Buffer.from("article"));
    const response = await publicFetch("https://example.com/page", {});
    expect(await response.text()).toBe("article");
    const [url, opts] = vi.mocked(request).mock.calls[0] as unknown as [
      URL, { agent: boolean; lookup: (name: string, options: { all: boolean }, cb: (...args: unknown[]) => void) => void },
    ];
    expect(url.hostname).toBe("example.com");
    expect(opts.agent).toBe(false);
    const cb = vi.fn();
    opts.lookup("example.com", { all: false }, cb);
    expect(cb).toHaveBeenLastCalledWith(null, addresses[0]!.address, 4);
    opts.lookup("example.com", { all: true }, cb);
    expect(cb).toHaveBeenLastCalledWith(null, addresses);
    expect(resolvePublicUrl).toHaveBeenCalledTimes(1);
  });

  it("handles compressed HTTP response bodies", async () => {
    upstream(200, gzipSync("readable text"), { "content-encoding": "gzip" });
    const res = await publicFetch("https://example.com/page", {});
    expect(await res.text()).toBe("readable text");
    expect(res.headers.has("content-encoding")).toBe(false);
  });

  it("rejects malformed upstream status without crashing the worker", async () => {
    const { res } = upstream(600);
    await expect(publicFetch("https://example.com/page", {})).rejects.toThrow(/invalid HTTP status/);
    expect(res.destroyed).toBe(true);
  });
});
