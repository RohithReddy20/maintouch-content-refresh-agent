import { describe, expect, it } from "vitest";
import { isPublicAddress, resolvePublicUrl, validatePublicUrl } from "./public-url.js";

describe("public website boundary", () => {
  it.each([
    "http://127.0.0.1", "http://2130706433", "http://0x7f000001", "http://10.1.2.3",
    "http://169.254.169.254/latest/meta-data", "http://172.16.0.1", "http://192.168.1.1",
    "http://100.100.100.200", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[fe80::1]",
    "http://localhost.", "http://secret.localhost", "http://office.internal", "http://printer",
    "file:///etc/passwd", "ftp://example.com", "https://user:password@example.com",
  ])("rejects %s before a request", (url) => expect(() => validatePublicUrl(url)).toThrow());

  it.each(["https://example.com", "http://example.org/docs", "https://8.8.8.8", "https://[2606:4700:4700::1111]"])(
    "accepts public URL %s", (url) => expect(validatePublicUrl(url).protocol).toMatch(/^https?:$/),
  );

  it("rejects mixed public/private DNS answers and exposes checked answers for connection pinning", async () => {
    await expect(resolvePublicUrl("https://example.com", async () => [
      { address: "93.184.215.14", family: 4 }, { address: "127.0.0.1", family: 4 },
    ])).rejects.toThrow(/private or reserved/);
    await expect(resolvePublicUrl("https://example.com", async () => [])).rejects.toThrow();
    const addresses = [{ address: "93.184.215.14", family: 4 }];
    expect((await resolvePublicUrl("https://example.com", async () => addresses)).addresses).toEqual(addresses);
  });

  it.each(["0.0.0.0", "192.0.2.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "2001:db8::1", "2002:7f00:1::", "fc00::1"])(
    "excludes nonpublic address %s", (address) => expect(isPublicAddress(address)).toBe(false),
  );
});

it("applies address checks to expanded IPv6 DNS answers and declines a mismatched family", async () => {
  expect(isPublicAddress("2001:0002:0000:0000:0000:0000:0000:0001")).toBe(false);
  expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  await expect(resolvePublicUrl("https://example.com", async () => [{ address: "8.8.8.8", family: 6 }])).rejects.toThrow();
});

it("stops waiting for DNS when the caller cancels", async () => {
  const controller = new AbortController();
  const request = resolvePublicUrl("https://example.com", () => new Promise(() => {}), controller.signal);
  controller.abort(new Error("request cancelled"));
  await expect(request).rejects.toThrow("request cancelled");
});
