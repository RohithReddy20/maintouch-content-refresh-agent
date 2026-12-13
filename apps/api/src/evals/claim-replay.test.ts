/** Exercise the live inbox check with frozen drafts. No model access, database, or fresh source crawl. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recheckClaimEvidence } from "@maintouch/shared";
import type { GoldenSet } from "./golden.js";
import { DEFAULT_EVALS_DIR } from "./rounds.js";

describe.each(["round-1", "round-2"])("saved editorial checks · %s", (round) => {
  const saved: GoldenSet = JSON.parse(readFileSync(join(DEFAULT_EVALS_DIR, "rounds", round, "golden-set.json"), "utf8"));
  const cases = saved.runs.flatMap((r) => r.hunks.map((h, i) => {
    const original = r.claims.filter((c) => c.hunkIndex === i);
    const check = (claims: typeof original) => recheckClaimEvidence(h, i, claims, r.page.url);
    return { original, current: check(original), h, i, url: r.page.url };
  }));

  it("preserves unresolved decisions and never adds another warning on reload", () => {
    for (const { original, current, h, i, url } of cases) {
      original.forEach((c, j) => {
        if (c.status !== "verified") expect(current[j]).toEqual(c);
      });
      expect(recheckClaimEvidence(h, i, current, url)).toEqual(current);
    }
  });

  it("holds broad review promises and unsupported sales conditions while keeping supported pricing", () => {
    const claims = cases.flatMap((c) => c.current);
    const held = claims.filter((c) => c.status === "needs_review");
    expect(held.some((c) => c.reasoning.includes("technical fixes") && c.downgradedFrom)).toBe(true);
    expect(held.some((c) => c.claim.includes("sales call") && c.evidenceVerbatim)).toBe(true);
    expect(claims.some((c) => c.claim.includes("starts at $149/month") && c.status === "verified")).toBe(true);
    if (round === "round-2") {
      expect(held.some((c) => c.claim.includes("most AI drafts") && c.origin === "deterministic")).toBe(true);
      for (const value of ["46%", "17%"]) {
        expect(held.some((c) => c.claim.includes(value) && c.reasoning.includes("2024"))).toBe(true);
      }
    }
  });
});
