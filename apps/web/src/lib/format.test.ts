import { describe, expect, it } from "vitest";
import { dateTime, duration, externalHttpUrl, humanize, int, pathOf, pct, plural, relTime, shortSha, signedPct, truncate, usd } from "./format";

describe("format", () => {
  it("makes web URLs navigable and resolves relative evidence against the crawled page", () => {
    expect(externalHttpUrl("https://example.com/source")).toBe("https://example.com/source");
    expect(externalHttpUrl("../guide", "https://example.com/docs/start")).toBe("https://example.com/guide");
    for (const value of ["javascript:void(0)", "data:text/plain,evidence", "file:///guide", "https://user:password@example.com/", "/docs", ""]) {
      expect(externalHttpUrl(value)).toBeNull();
    }
  });
  it("usd keeps cents, and 4 decimals for sub-cent amounts", () => {
    expect(usd(1.3559)).toBe("$1.36");
    expect(usd("23.31974")).toBe("$23.32");
    expect(usd(0.00034)).toBe("$0.0003");
    expect(usd(0)).toBe("$0.00");
    expect(usd(null)).toBe("—");
  });

  it("int / pct / signedPct", () => {
    expect(int(6252)).toBe("6,252");
    expect(pct(0.4123)).toBe("41%");
    expect(pct(0.4123, 1)).toBe("41.2%");
    expect(signedPct(-0.218)).toBe("−21.8%");
    expect(signedPct(0.05)).toBe("+5.0%");
    expect(signedPct(undefined)).toBe("—");
  });

  it("relTime and dateTime", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    expect(relTime("2026-12-04T11:59:40Z", now)).toBe("just now");
    expect(relTime("2026-12-04T11:57:00Z", now)).toBe("3 minutes ago");
    expect(relTime("2026-12-02T12:00:00Z", now)).toBe("2 days ago");
    expect(relTime("2026-12-06T12:00:00Z", now)).toBe("in 2 days");
    expect(relTime(null, now)).toBe("never");
    expect(dateTime("not a date")).toBe("—");
  });

  it("strings", () => {
    expect(shortSha("b7971e309b66abc")).toBe("b7971e3");
    expect(pathOf("https://maintouch.com/blogs/schema-ai?x=1")).toBe("/blogs/schema-ai");
    expect(pathOf("/already/a/path")).toBe("/already/a/path");
    expect(duration(950)).toBe("950 ms");
    expect(duration(4026)).toBe("4.0 s");
    expect(duration(302_992)).toBe("5 min 3 s");
    expect(truncate("abcdefghij", 5)).toBe("abcd…");
    expect(humanize("awaiting_approval")).toBe("Awaiting approval");
    expect(plural(1, "hunk")).toBe("1 hunk");
    expect(plural(3, "hunk")).toBe("3 hunks");
  });
});
