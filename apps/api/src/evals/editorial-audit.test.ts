import { cpSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditRoot, loadCases, maskedCases, reviewed, summarize } from "./editorial-audit.js";
import { comparison, challengeResults } from "./scope-report.js";
import { controls } from "./editorial-controls.js";

describe("masked editorial audit of the saved rounds", () => {
  const rows = reviewed();

  it("includes every edit once and exposes only the reading material", () => {
    const input = loadCases();
    const cards = maskedCases(input);
    expect(cards).toHaveLength(43);
    expect(new Set(cards.map(c => c.page)).size).toBe(5);
    expect(new Set(cards.map(c => c.code)).size).toBe(43);
    expect(cards.map(c => c.code)).toEqual(rows.map(r => r.code));
    expect(input.cases.slice(0, 5).map(r => r.round)).toContain(2);
    for (const card of cards) {
      expect(Object.keys(card)).toEqual(["code", "page", "section", "original", "proposed", "cited", "quotes"]);
      for (const q of card.quotes) expect(Object.keys(q)).toEqual(["source", "text"]);
    }
  });

  it("refuses a changed rating before opening the answer key", () => {
    const dir = mkdtempSync(join(tmpdir(), "editorial-lock-"));
    try {
      cpSync(auditRoot, dir, { recursive: true });
      appendFileSync(join(dir, "labels.tsv"), "\n");
      expect(() => reviewed(dir)).toThrow("Locked file changed: labels.tsv");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accounts for every baseline decision, overlap and warning without scoring uncertainty", () => {
    expect(summarize(rows)).toMatchObject({
      edits: 43, pages: 5, decisions: { keep: 13, revise: 19, hold: 9, uncertain: 2 },
      unsupported: 17, savedPasses: 21, replayPasses: 16, warnings: 29,
      riskyBefore: ["E01", "E02", "E03", "E05", "E14", "E33", "E35"],
      riskyAfter: ["E03", "E05", "E14", "E35"],
      keepsBlocked: ["E21", "E22", "E23", "E43"],
      transitions: ["E01", "E02", "E21", "E33", "E42"],
      extra: { direct: 6, short_quote: 4, avoidable: 1, uncertain: 1 },
      coverage: { saved: 6, added: 3, recheck: 3, verified_in_error: 3, other_block: 1, missing_relation: 1 },
    });
    expect(rows.filter(r => r.label.decision === "uncertain").map(r => r.code)).toEqual(["E19", "E39"]);
    expect(rows.filter(r => r.round === 1)).toHaveLength(24);
    expect(rows.filter(r => r.round === 2)).toHaveLength(19);
    for (const row of rows) {
      if (row.label.evidence === "unsupported") {
        expect(row.label.fragment.length).toBeGreaterThan(0);
        expect(row.edit.proposedText).toContain(row.label.fragment);
        expect(row.edit.originalText).not.toContain(row.label.fragment);
      }
      const finding = row.finding;
      if (finding && finding.claim !== "-") {
        const index = Number(finding.claim);
        const warning = row.saved.warnings.find(w => w.claim === index);
        if (["verified_in_error", "other_block"].includes(finding.finding)) {
          expect(row.claims[index - 1]?.status).toBe("verified");
          expect(warning).toBeUndefined();
        } else {
          expect(warning?.change).toBe(finding.finding === "recheck" ? "downgraded" : finding.finding);
        }
      }
    }
  });

  it("resolves source references and distinguishes the short trial excerpt from its complete FAQ", () => {
    const excerpts = JSON.parse(readFileSync(join(auditRoot, "excerpts.json"), "utf8"));
    for (const row of rows) {
      for (const ref of row.label.sources.split(" ")) {
        const [key, range] = ref.split(":");
        for (const n of range!.split("-")) expect(excerpts[`${key}:${n}`], ref).toBeTruthy();
      }
    }
    expect(excerpts["S14:193"]).toContain("No sales call needed");
    for (const row of rows) {
      for (const w of row.notes.filter(n => n.category === "short_quote")) {
        const quote = row.claims[Number(w.claim) - 1]!.evidenceSnippet!;
        expect(excerpts["S14:193"]).toContain(quote);
        expect(quote.toLowerCase()).not.toContain("sales call");
      }
    }
  });

  it("shows the frozen comparison and today's decision separately", () => {
    const report = comparison(rows);
    expect(report.frozen.unsupported).toEqual(["E03", "E05", "E14", "E35"]);
    expect(report.current.unsupported).toEqual([]);
    expect(report.current.blockedKeeps.filter(code => !report.frozen.blockedKeeps.includes(code))).toEqual([]);
    expect(rows.flatMap(r => r.saved.warnings).filter(w => w.change === "added")).toHaveLength(4);
    expect(rows.flatMap(r => r.saved.warnings).filter(w => w.change === "downgraded")).toHaveLength(8);
  });
});

describe("broader synthetic challenge", () => {
  it("tracks the 40 decisions separately from four renderings of each case", () => {
    const result = challengeResults();
    expect(result.unique).toEqual({ total: 40, original: 24, first: 33, current: 40, falseAlarms: 0, missed: 0 });
    expect(result.formatted.total).toBe(160);
    expect(result.mismatches).toEqual([]);
    for (const row of result.plain) {
      expect(result.plain.filter(r => r.name === row.name).map(r => r.expected)).toEqual(["pass", "review"]);
    }
  });
});

describe("independent synthetic claim probes", () => {
  const results = controls();
  it("keeps all five contrasting pairs visible and reports known mismatches", () => {
    expect(results).toHaveLength(10);
    for (let i = 0; i < results.length; i += 2) {
      expect(results[i]!.name.split(" · ")[0]).toEqual(results[i + 1]!.name.split(" · ")[0]);
      expect([results[i]!.expect, results[i + 1]!.expect]).toEqual(["pass", "review"]);
    }
    const gaps = results.filter(r => !r.matches).map(r => r.name);
    expect(gaps).toEqual([]);
  });
});
