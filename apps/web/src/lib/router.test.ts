import { describe, expect, it } from "vitest";
import { buildHash, parseHash } from "./router.svelte";

describe("hash routes", () => {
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
