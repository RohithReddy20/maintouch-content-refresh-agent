import { describe, expect, it } from "vitest";
import { cleanupSemantic, diffStats, diffTokens, foldUnchanged, sideText, tokenize, wordDiff, type DiffOp } from "./diff";

/** Both sides rebuild exactly, and no two adjacent ops share a type. */
function expectLossless(before: string, after: string, ops: DiffOp[]) {
  expect(sideText(ops, "before")).toBe(before);
  expect(sideText(ops, "after")).toBe(after);
  for (let i = 1; i < ops.length; i++) expect(ops[i]!.type === ops[i - 1]!.type).toBe(false);
  for (const op of ops) expect(op.text.length).toBeGreaterThan(0);
}

/** Classic O(NM) LCS length, the oracle for Myers' minimality. */
function lcsLength(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
  return dp[a.length]![b.length]!;
}

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const VOCAB = ["the", "a", "schema", "AI", "search", "page", "Maintouch", "fixes", ",", ".", "$149", "2026", "and", "of"];

function sentence(rand: () => number, words: number): string {
  return Array.from({ length: words }, () => VOCAB[Math.floor(rand() * VOCAB.length)]).join(" ");
}

describe("tokenize", () => {
  it("round-trips and keeps words, numbers, contractions and URLs whole", () => {
    const s = "Don't pay $2,999/month — see [pricing](https://maintouch.com/pricing).\n\nIt's 3.17 < 3.5!";
    const tokens = tokenize(s);
    expect(tokens.join("")).toBe(s);
    expect(tokens).toContain("Don't");
    expect(tokens).toContain("2,999");
    expect(tokens).toContain("3.17");
    expect(tokens).toContain("https://maintouch.com/pricing");
    expect(tokens).toContain("\n\n");
    expect(tokens).toContain("—");
  });

  it("returns no tokens for an empty string", () => {
    expect(tokenize("")).toEqual([]);
  });
});

describe("wordDiff", () => {
  it("identical text is one equality", () => {
    expect(wordDiff("Same words here.", "Same words here.")).toEqual([{ type: "equal", text: "Same words here." }]);
    expect(wordDiff("", "")).toEqual([]);
  });

  it("pure insertion at the start, middle and end", () => {
    expect(wordDiff("schema markup", "AI schema markup")).toEqual([
      { type: "insert", text: "AI " },
      { type: "equal", text: "schema markup" },
    ]);
    expect(wordDiff("add schema to pages", "add validated schema to pages")).toEqual([
      { type: "equal", text: "add " },
      { type: "insert", text: "validated " },
      { type: "equal", text: "schema to pages" },
    ]);
    const before = "Approved pages go live.";
    const after = "Approved pages go live.\n\nA human reviews them first.";
    const ops = wordDiff(before, after);
    expect(ops).toEqual([
      { type: "equal", text: before },
      { type: "insert", text: "\n\nA human reviews them first." },
    ]);
  });

  it("pure deletion", () => {
    const ops = wordDiff("You can start for free. The free tier covers 35 prompts.", "You can start for free.");
    expect(ops).toEqual([
      { type: "equal", text: "You can start for free." },
      { type: "delete", text: " The free tier covers 35 prompts." },
    ]);
    expect(wordDiff("gone", "")).toEqual([{ type: "delete", text: "gone" }]);
    expect(wordDiff("", "new")).toEqual([{ type: "insert", text: "new" }]);
  });

  it("replacement in the middle is one strike and one underline", () => {
    const before = "The free tier tracks 35 prompts across 5 engines.";
    const after = "The paid tier tracks 40 prompts across 5 engines.";
    const ops = wordDiff(before, after);
    expectLossless(before, after, ops);
    expect(ops).toEqual([
      { type: "equal", text: "The " },
      { type: "delete", text: "free" },
      { type: "insert", text: "paid" },
      { type: "equal", text: " tier tracks " },
      { type: "delete", text: "35" },
      { type: "insert", text: "40" },
      { type: "equal", text: " prompts across 5 engines." },
    ]);
  });

  it("wraps text in a Markdown link as two insertions around the unchanged words", () => {
    const before = "The system audits your site for missing or broken schema.";
    const after = "The system [audits your site for missing or broken schema](https://maintouch.com/platform/technical-seo).";
    const ops = wordDiff(before, after);
    expectLossless(before, after, ops);
    expect(ops).toEqual([
      { type: "equal", text: "The system " },
      { type: "insert", text: "[" },
      { type: "equal", text: "audits your site for missing or broken schema" },
      { type: "insert", text: "](https://maintouch.com/platform/technical-seo)" },
      { type: "equal", text: "." },
    ]);
  });

  it("starts an appended sentence after the period, not before it", () => {
    const before = "Updates happen automatically when content changes.";
    const after = "Updates happen automatically when content changes. Maintouch's module covers Product schema.";
    expect(wordDiff(before, after)).toEqual([
      { type: "equal", text: before },
      { type: "insert", text: " Maintouch's module covers Product schema." },
    ]);
    const mid = "Validate it. The key is the CMS. Done.";
    const midAfter = "Validate it. The key is the CMS. It injects JSON-LD. Done.";
    const ops = wordDiff(mid, midAfter);
    expectLossless(mid, midAfter, ops);
    expect(ops.find((o) => o.type === "insert")?.text).toBe(" It injects JSON-LD.");
  });

  it("handles punctuation and whitespace-only changes", () => {
    const a = wordDiff("Hello, world.", "Hello world!");
    expectLossless("Hello, world.", "Hello world!", a);
    expect(a.filter((o) => o.type === "delete").map((o) => o.text)).toEqual([",", "."]);
    expect(a.filter((o) => o.type === "insert").map((o) => o.text)).toEqual(["!"]);

    const b = wordDiff("two  spaces\nhere", "two spaces here");
    expectLossless("two  spaces\nhere", "two spaces here", b);
    expect(b.filter((o) => o.type === "equal").map((o) => o.text)).toEqual(["two", "spaces", "here"]);
  });

  it("does not shred a rewritten sentence on shared filler words", () => {
    const before = "the cat sat on the mat";
    const after = "a dog lay on a rug";
    const ops = wordDiff(before, after);
    expectLossless(before, after, ops);
    // Raw token diff would keep the spaces and "on" as equalities between every word; cleanup merges them.
    expect(ops.length).toBeLessThanOrEqual(2);
    expect(wordDiff(before, after, { cleanup: false }).length).toBeGreaterThan(ops.length);
  });

  it("is lossless and minimal on random edits (Myers equals the LCS)", () => {
    const rand = rng(42);
    for (let trial = 0; trial < 300; trial++) {
      const a = sentence(rand, Math.floor(rand() * 25));
      const words = a ? a.split(" ") : [];
      const edited = words.flatMap((w) => {
        const r = rand();
        if (r < 0.15) return [];
        if (r < 0.3) return [VOCAB[Math.floor(rand() * VOCAB.length)]!];
        if (r < 0.4) return [w, VOCAB[Math.floor(rand() * VOCAB.length)]!];
        return [w];
      });
      const b = edited.join(" ");
      const ta = tokenize(a);
      const tb = tokenize(b);
      const raw = diffTokens(ta, tb);
      expectLossless(a, b, raw);
      const equalTokens = raw.filter((o) => o.type === "equal").reduce((n, o) => n + tokenize(o.text).length, 0);
      expect(equalTokens).toBe(lcsLength(ta, tb));
      expectLossless(a, b, wordDiff(a, b));
    }
  });

  it("stays fast on a large document with scattered edits", () => {
    const rand = rng(7);
    const words = sentence(rand, 20_000).split(" ");
    const edited = [...words];
    for (let i = 0; i < 60; i++) edited[Math.floor(rand() * edited.length)] = "EDITED";
    const before = words.join(" ");
    const after = edited.join(" ");
    const t0 = performance.now();
    const ops = wordDiff(before, after);
    const ms = performance.now() - t0;
    expectLossless(before, after, ops);
    expect(diffStats(ops).inserted).toBeGreaterThan(0);
    expect(ms).toBeLessThan(500);
  });

  it("falls back to one replacement for a total rewrite past maxEdits, still fast and lossless", () => {
    const rand = rng(99);
    const before = sentence(rand, 6_000);
    const after = Array.from({ length: 6_000 }, (_, i) => `w${i}`).join(" ");
    const t0 = performance.now();
    const ops = wordDiff(before, after, { maxEdits: 500 });
    expect(performance.now() - t0).toBeLessThan(1_000);
    expectLossless(before, after, ops);
  });
});

describe("cleanupSemantic", () => {
  it("keeps long equalities between small changes", () => {
    const ops: DiffOp[] = [
      { type: "delete", text: "a" },
      { type: "equal", text: " long unchanged stretch of words " },
      { type: "insert", text: "b" },
    ];
    expect(cleanupSemantic(ops)).toEqual(ops);
  });

  it("orders each change run as deletion then insertion", () => {
    expect(
      cleanupSemantic([
        { type: "insert", text: "new" },
        { type: "delete", text: "old" },
      ]),
    ).toEqual([
      { type: "delete", text: "old" },
      { type: "insert", text: "new" },
    ]);
  });
});

describe("diffStats", () => {
  it("counts inserted and deleted words, not whitespace", () => {
    expect(diffStats(wordDiff("one two three", "one four five three"))).toEqual({ inserted: 2, deleted: 1 });
  });
});

describe("foldUnchanged", () => {
  const long = Array.from({ length: 80 }, (_, i) => `w${i}`).join(" ");

  it("folds the middle of a long equality between changes and keeps context on both sides", () => {
    const ops: DiffOp[] = [
      { type: "insert", text: "New lead. " },
      { type: "equal", text: long },
      { type: "insert", text: " New tail." },
    ];
    const segs = foldUnchanged(ops, 5, 20);
    expect(segs.map((s) => s.type)).toEqual(["insert", "equal", "fold", "equal", "insert"]);
    const fold = segs.find((s) => s.type === "fold") as { words: number; text: string };
    expect(fold.words).toBe(70);
    expect(segs.map((s) => s.text).join("")).toBe(ops.map((o) => o.text).join(""));
  });

  it("keeps only trailing context before the first change and leading context after the last", () => {
    const segs = foldUnchanged([{ type: "equal", text: long }, { type: "insert", text: " end" }], 5, 20);
    expect(segs.map((s) => s.type)).toEqual(["fold", "equal", "insert"]);
    expect(segs[1]!.text).toBe("w75 w76 w77 w78 w79");
  });

  it("leaves short equalities and change-free diffs alone", () => {
    const ops: DiffOp[] = [
      { type: "equal", text: "short context" },
      { type: "delete", text: " x" },
    ];
    expect(foldUnchanged(ops)).toEqual(ops);
    expect(foldUnchanged([{ type: "equal", text: long }], 5, 20)).toEqual([{ type: "equal", text: long }]);
  });
});
