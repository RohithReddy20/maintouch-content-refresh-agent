import { describe, expect, it } from "vitest";
import { buildHash, leavesForm, parseHash } from "./router.svelte";

describe("hash routes", () => {
  it("protects only the forms a navigation will remove", () => {
    const current = parseHash("#/inbox/article?ws=a&settings=website");
    for (const [hash, review, settings] of [
      ["#/inbox/article?ws=a", false, true],
      ["#/inbox/article?ws=a&settings=publishing", false, false],
      ["#/inbox/article?ws=a&draft=pick", false, true],
      ["#/inbox/other?ws=a&settings=website", true, false],
      ["#/brand?ws=a&section=settings", true, false],
      ["#/inbox/article?ws=b&settings=website", true, true],
      ["#/inbox/article?ws=a&setup=new", true, true],
      ["#/runs?ws=a", true, true],
    ] as const) {
      expect(leavesForm("review", current, parseHash(hash))).toBe(review);
      expect(leavesForm("settings", current, parseHash(hash))).toBe(settings);
    }
  });

  it("parses view, id and query", () => {
    expect(parseHash("#/inbox/abc-123?ws=w1&state=published")).toEqual({ view: "inbox", id: "abc-123", query: { ws: "w1", state: "published" } });
    expect(parseHash("#/evals")).toEqual({ view: "evals", id: null, query: {} });
  });

  it("falls back to the inbox for unknown or empty hashes", () => {
    expect(parseHash("").view).toBe("inbox");
    expect(parseHash("#/nope/x").view).toBe("inbox");
    expect(parseHash("#/inbox/%?ws=w1")).toEqual({ view: "inbox", id: null, query: { ws: "w1" } });
  });

  it("round-trips and drops empty query values", () => {
    const h = buildHash("runs", "r 1", { ws: "w1", q: "", gone: null });
    expect(h).toBe("#/runs/r%201?ws=w1");
    expect(parseHash(h)).toEqual({ view: "runs", id: "r 1", query: { ws: "w1" } });
  });
});
