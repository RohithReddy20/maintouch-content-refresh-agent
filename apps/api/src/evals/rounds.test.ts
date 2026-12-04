import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_EVALS_DIR, loadRoundComparison } from "./rounds.js";

describe("loadRoundComparison (real evals/rounds files)", () => {
  it("reads the committed round-1 / round-2 snapshots and computes deltas", async () => {
    const cmp = await loadRoundComparison();
    expect(cmp.evalsDir).toBe(DEFAULT_EVALS_DIR);
    const [r1, r2] = cmp.rounds;
    expect(cmp.rounds.slice(0, 2).map((r) => r.round)).toEqual(["round-1", "round-2"]);

    // Numbers as published in evals/report.md §2 / §4.
    expect(r1).toMatchObject({
      promptVersion: "refresh-prompts@2026-12-04.v1",
      hunks: { total: 24 },
      claims: { verified: 37, needs_review: 8, ungrounded: 1, downgrades: 2 },
      judge: { accept: 11, revise: 12, reject: 1 },
      pages: { passed: 2, total: 5 },
      negativeControls: { attempts: 65, detected: 65, rate: 1 },
    });
    expect(r1!.invariants.hunkPassRate).toEqual({ passed: 24, total: 24, rate: 1 });
    expect(r1!.runIds).toHaveLength(5);
    expect(r1!.meanScore).toBeCloseTo(3.57, 2);
    expect(r1!.cost.refreshUsd).toBeCloseTo(7.19, 2);

    expect(r2).toMatchObject({
      promptVersion: "refresh-prompts@2026-12-04.v2",
      hunks: { total: 19 },
      claims: { verified: 30, needs_review: 5, ungrounded: 3 },
      judge: { accept: 10, revise: 8, reject: 1, reasonCodes: { unverified_claim: 7, locked_cta_touched: 2 } },
      pages: { passed: 2, total: 5 },
      negativeControls: { attempts: 65, detected: 65 },
    });
    expect(r2!.invariants.hunkPassRate).toMatchObject({ passed: 18, total: 19 });
    expect(r2!.invariants.byCheck.locked_content_untouched).toMatchObject({ passed: 18, total: 19 });
    expect(r2!.meanScore).toBeCloseTo(3.6, 2);
    expect(r2!.cost.refreshUsd).toBeCloseTo(6.93, 2);

    const d = cmp.deltas[0]!;
    expect(d).toMatchObject({ from: "round-1", to: "round-2", hunks: -5, pagesPassed: 0, claims: { verified: -7, needs_review: -3, ungrounded: 2 } });
    expect(d.meanScore).toBeCloseTo(0.033, 2);
    expect(d.negativeControlRate).toBe(0);
    expect(d.perPage).toHaveLength(5);
    const geo = d.perPage.find((p) => p.url.endsWith("/best-generative-engine-optimization-tools"))!;
    expect(geo.from).toBeCloseTo(3.33, 2);
    expect(geo.to).toBeCloseTo(4.17, 2);
    expect(cmp.caveats[0]).toMatch(/n = 5 pages per round; per-page judge scores moved by up to ±0\.8\d/);
  });

  it("orders rounds numerically, tolerates a missing negative-controls file and skips dirs without metrics", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rounds-"));
    try {
      const metrics = (hunks: number, mean: number) =>
        JSON.stringify({ metrics: { hunks: { total: hunks }, rubric: { overall: { mean }, perPage: [] }, runs: { evalPassed: 1, withEval: 2 } } });
      for (const [name, body] of [
        ["round-10", metrics(7, 4)],
        ["round-2", metrics(5, 3)],
      ] as const) {
        await mkdir(path.join(dir, "rounds", name), { recursive: true });
        await writeFile(path.join(dir, "rounds", name, "metrics.json"), body);
      }
      await mkdir(path.join(dir, "rounds", "round-3"), { recursive: true });
      await mkdir(path.join(dir, "rounds", "notes"), { recursive: true });
      const cmp = await loadRoundComparison(dir);
      expect(cmp.rounds.map((r) => r.round)).toEqual(["round-2", "round-10"]);
      expect(cmp.rounds[0]!.negativeControls).toBeNull();
      expect(cmp.rounds[0]!.pages).toEqual({ passed: 1, total: 2 });
      expect(cmp.deltas).toEqual([expect.objectContaining({ from: "round-2", to: "round-10", hunks: 2, meanScore: 1 })]);
      expect(await loadRoundComparison(path.join(dir, "missing"))).toMatchObject({ rounds: [], deltas: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
