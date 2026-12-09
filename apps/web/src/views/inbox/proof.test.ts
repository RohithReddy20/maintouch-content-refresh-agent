import { describe, expect, it } from "vitest";
import { foldUnchanged, wordDiff } from "$lib/diff";
import { locateClaims, numberClaims, proofPieces, sentenceAt, sentenceSpans } from "./proof";

const textOf = (text: string, s: { start: number; end: number }) => text.slice(s.start, s.end);

describe("sentenceSpans", () => {
  it("splits after sentence ends and at line breaks, covering the text contiguously", () => {
    const text = "Plans start at $149/month. A 5-day trial is free!\n\n- Works with Webflow\n**Which tools execute?**\nMaintouch does.";
    const spans = sentenceSpans(text);
    expect(spans.map((s) => text.slice(s.start, s.contentEnd))).toEqual([
      "Plans start at $149/month.",
      "A 5-day trial is free!",
      "- Works with Webflow",
      "**Which tools execute?**",
      "Maintouch does.",
    ]);
    expect(spans[0]!.start).toBe(0);
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.start).toBe(spans[i - 1]!.end);
    expect(spans[spans.length - 1]!.end).toBe(text.length);
  });

  it("does not split decimals, domains or a trailing fragment", () => {
    const text = "Score 3.5 on maintouch.com today";
    expect(sentenceSpans(text).map((s) => textOf(text, s))).toEqual([text]);
    expect(sentenceSpans("")).toEqual([]);
    expect(sentenceSpans("  \n ")).toEqual([]);
  });

  it("finds the sentence for an offset", () => {
    const spans = sentenceSpans("One. Two.");
    expect(sentenceAt(spans, 0)).toBe(0);
    expect(sentenceAt(spans, 5)).toBe(1);
    expect(sentenceAt(spans, 99)).toBe(1);
  });
});

describe("locateClaims and numberClaims", () => {
  const text = "Maintouch tracks five engines. Analytics & Visibility starts at $149/month, with a 5-day free trial.";
  const spans = sentenceSpans(text);

  it("places a paraphrased claim on the sentence that shares most of its words", () => {
    const located = locateClaims(
      [
        { id: "price", claim: "Analytics & Visibility starts at $149/month" },
        { id: "trial", claim: "Analytics & Visibility comes with a 5-day free trial" },
        { id: "engines", claim: "Maintouch tracks 5 engines" },
        { id: "nowhere", claim: "Gartner named it a leader" },
      ],
      text,
      spans,
    );
    expect(located.get("price")).toBe(1);
    expect(located.get("trial")).toBe(1);
    expect(located.get("engines")).toBe(0);
    expect(located.get("nowhere")).toBeNull();
  });

  it("numbers claims in reading order, unplaced last", () => {
    const located = new Map<string, number | null>([
      ["a", 1],
      ["b", null],
      ["c", 0],
    ]);
    const numbered = numberClaims([{ id: "a" }, { id: "b" }, { id: "c" }], located);
    expect(numbered.map((x) => [x.claim.id, x.n])).toEqual([
      ["c", 1],
      ["a", 2],
      ["b", 3],
    ]);
  });
});

describe("proofPieces", () => {
  it("rebuilds the after-text, tags sentences and puts each marker after its sentence's words", () => {
    const before = "Plans start at $99. Support is included.";
    const after = "Plans start at $149/month. Support is included. A 5-day trial is free.";
    const spans = sentenceSpans(after);
    const pieces = proofPieces(wordDiff(before, after), spans, new Map([[0, [1]], [2, [2, 3]]]));
    const rebuilt = pieces.map((p) => (p.kind === "equal" || p.kind === "insert" || p.kind === "fold" ? p.text : "")).join("");
    expect(rebuilt).toBe(after);
    const markers = pieces.flatMap((p, i) => (p.kind === "marker" ? [{ i, numbers: p.numbers }] : []));
    expect(markers.map((m) => m.numbers)).toEqual([[1], [2, 3]]);
    // The text right before each marker ends its sentence.
    const textBefore = (i: number) =>
      pieces
        .slice(0, i)
        .map((p) => (p.kind === "equal" || p.kind === "insert" ? p.text : ""))
        .join("");
    expect(textBefore(markers[0]!.i).endsWith("$149/month.")).toBe(true);
    expect(textBefore(markers[1]!.i).endsWith("trial is free.")).toBe(true);
    // Deleted words belong to the sentence they were cut from.
    const del = pieces.find((p) => p.kind === "delete");
    expect(del && "sentence" in del ? del.sentence : null).toBe(0);
  });

  it("puts a marker whose sentence is folded right after the fold", () => {
    const filler = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const before = `Intro. ${filler}. Old ending.`;
    const after = `New intro. ${filler}. Old ending.`;
    const spans = sentenceSpans(after);
    const segments = foldUnchanged(wordDiff(before, after));
    expect(segments.some((s) => s.type === "fold")).toBe(true);
    const pieces = proofPieces(segments, spans, new Map([[1, [1]]]));
    const foldAt = pieces.findIndex((p) => p.kind === "fold");
    const markerAt = pieces.findIndex((p) => p.kind === "marker");
    expect(markerAt).toBe(foldAt + 1);
  });
});
