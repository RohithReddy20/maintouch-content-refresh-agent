import { describe, expect, it } from "vitest";
import { computeGscSignals, expectedCtr, positionForCtr, type GscRowLite } from "./metrics.js";

/** 12 Monday week starts ending 2026-11-23. */
const WEEKS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 8, 7) + i * 7 * 86_400_000).toISOString().slice(0, 10));

function series(query: string, fn: (w: number) => { clicks: number; impressions: number; position: number }): GscRowLite[] {
  return WEEKS.map((date, w) => ({ query, date, ...fn(w) }));
}

describe("CTR curve", () => {
  it("is monotonically decreasing and invertible", () => {
    let prev = Infinity;
    for (let p = 1; p <= 60; p += 0.5) {
      const c = expectedCtr(p);
      expect(c).toBeLessThanOrEqual(prev);
      prev = c;
      expect(positionForCtr(c)).toBeCloseTo(p, 5);
    }
    expect(expectedCtr(1)).toBeGreaterThan(0.2);
    expect(expectedCtr(15)).toBeLessThan(0.01);
  });
});

describe("computeGscSignals", () => {
  it("distinguishes missing calendar weeks from a measured loss of all clicks", () => {
    const rows = series("q", (i) => ({ clicks: i < 8 ? 20 : 0, impressions: 400, position: 12 }));
    const opts = { lastWeek: WEEKS.at(-1)! };
    expect(computeGscSignals(rows.slice(0, 8), opts)).toMatchObject({ comparable: false, decay: 0, ctrDrop: 0, strikingScore: 0 });
    expect(computeGscSignals(rows.filter((_, i) => i !== 5), opts)).toMatchObject({ comparable: false, decay: 0 });
    expect(computeGscSignals(rows, opts)).toMatchObject({ comparable: true, decay: 1, clicksPrior8wAvg: 80, clicksRecent4w: 0 });
  });
  it("measures click decay recent-4w vs prior-8w (scaled to 4 weeks)", () => {
    const rows = series("track ai visibility tools", (w) => ({
      clicks: w < 8 ? 50 : 25,
      impressions: 1000,
      position: 4,
    }));
    const s = computeGscSignals(rows);
    expect(s.weeks).toBe(12);
    expect(s.clicksRecent4w).toBe(100);
    expect(s.clicksPrior8wAvg).toBe(200);
    expect(s.decay).toBeCloseTo(0.5, 4);
  });

  it("dampens decay on tiny volumes", () => {
    const rows = series("q", (w) => ({ clicks: w < 8 ? 1 : 0, impressions: 60, position: 9 }));
    const s = computeGscSignals(rows);
    // raw decay is 100%, but 4 prior clicks / 4 weeks is noise
    expect(s.decay).toBeLessThanOrEqual(0.2);
  });

  it("is 0 decay for growing pages", () => {
    const rows = series("q", (w) => ({ clicks: 10 + w * 5, impressions: 500 + w * 50, position: 6 }));
    expect(computeGscSignals(rows).decay).toBe(0);
  });

  it("finds striking-distance queries (avg pos 8–20, enough impressions) over the last 4 weeks", () => {
    const rows = [
      ...series("best geo tools", () => ({ clicks: 4, impressions: 400, position: 11.5 })),
      ...series("geo vs seo", () => ({ clicks: 60, impressions: 900, position: 3 })), // page 1 already
      ...series("geo checklist", () => ({ clicks: 0, impressions: 20, position: 14 })), // too few impressions
      ...series("generative engine optimization", (w) => ({ clicks: 1, impressions: 300, position: w < 8 ? 25 : 18 })), // moved into range
    ];
    const s = computeGscSignals(rows);
    expect(s.strikingQueries.map((q) => q.query)).toEqual(["best geo tools", "generative engine optimization"]);
    expect(s.strikingQueries[0]).toEqual({ query: "best geo tools", position: 11.5, impressions: 1600 });
    // Σ impressions × proximity ≈ 1600×0.85 + 1200×0.58 ≈ 2,066 → 1 − e^(−2066/6000) ≈ 0.29
    expect(s.strikingScore).toBeCloseTo(0.29, 2);
  });

  it("scores closer-to-page-1 striking queries higher", () => {
    const near = computeGscSignals(series("q", () => ({ clicks: 2, impressions: 300, position: 8.5 })));
    const far = computeGscSignals(series("q", () => ({ clicks: 1, impressions: 300, position: 19.5 })));
    expect(near.strikingScore).toBeGreaterThan(far.strikingScore);
  });

  it("ctrDrop flags CTR loss at stable rankings, not CTR loss explained by lost rankings", () => {
    // Stable position 3, CTR halves (answer box absorbing clicks).
    const ctrLoss = computeGscSignals(series("q", (w) => ({ impressions: 2000, position: 3, clicks: w < 8 ? 200 : 100 })));
    expect(ctrLoss.ctrDrop).toBeGreaterThan(0.4);
    expect(ctrLoss.decay).toBeGreaterThan(0.4);

    // Position slips 3 → 6 and CTR falls exactly as the curve predicts: a ranking problem (decay), not a CTR anomaly.
    const rankLoss = computeGscSignals(
      series("q", (w) => {
        const position = w < 8 ? 3 : 6;
        return { impressions: 2000, position, clicks: Math.round(2000 * expectedCtr(position)) };
      }),
    );
    expect(rankLoss.decay).toBeGreaterThan(0.5);
    expect(rankLoss.ctrDrop).toBeLessThan(0.05);
  });

  it("dampens ctrDrop when prior clicks are too few to compare CTRs", () => {
    const s = computeGscSignals(series("q", (w) => ({ impressions: 600, position: 14, clicks: w < 8 ? 2 : 1 })));
    expect(s.ctrDrop).toBeLessThan(0.15);
  });

  it("handles short histories and empty input", () => {
    const short = computeGscSignals(series("q", () => ({ clicks: 5, impressions: 100, position: 5 })).slice(-3));
    expect(short.clicksPrior8wAvg).toBe(0);
    expect(short.decay).toBe(0);
    const empty = computeGscSignals([]);
    expect(empty).toMatchObject({ weeks: 0, decay: 0, strikingScore: 0, ctrDrop: 0, positionRecent: null });
  });
});
