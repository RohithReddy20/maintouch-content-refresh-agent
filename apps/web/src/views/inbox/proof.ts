/**
 * Claims numbered to their place in a suggestion-mode diff (DESIGN_PLAN.md §6: hovering a claim pixel highlights its
 * sentence). Pure: split the proposed text into sentences, find the sentence each claim talks about, then cut the
 * diff's segments at sentence edges so each piece knows its sentence and a marker can follow the sentence it numbers.
 */
import type { ProofSegment } from "$lib/diff";

export interface SentenceSpan {
  /** Offsets into the text; spans are contiguous and cover it from 0 to its length. */
  start: number;
  end: number;
  /** End of the sentence's words, before trailing whitespace (where its claim marker goes). */
  contentEnd: number;
}

const CLOSERS = /[.!?"'”’)\]*_]/;

/** Sentences of a (Markdown-ish) text: split after . ! ? followed by whitespace, and at every line break. */
export function sentenceSpans(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  const n = text.length;
  let start = 0;
  const close = (stop: number, end: number) => {
    const words = text.slice(start, stop).trimEnd();
    if (!words.trim()) {
      // Blank line: its whitespace joins the previous sentence (or, at the top, the next one).
      if (spans.length) {
        spans[spans.length - 1]!.end = end;
        start = end;
      }
      return;
    }
    spans.push({ start, end, contentEnd: start + words.length });
    start = end;
  };
  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    if (ch !== "\n" && ch !== "." && ch !== "!" && ch !== "?") continue;
    let stop = i;
    if (ch !== "\n") {
      let j = i + 1;
      while (j < n && CLOSERS.test(text[j]!)) j++;
      if (j < n && !/\s/.test(text[j]!)) continue; // "3.5", "e.g.x", "maintouch.com"
      stop = j;
    }
    let k = ch === "\n" ? i + 1 : stop;
    while (k < n && /\s/.test(text[k]!)) k++;
    close(stop, k);
    i = k - 1;
  }
  if (start < n) close(n, n);
  return spans;
}

/** Index of the sentence holding offset `pos` (the last one past the end); -1 when there are none. */
export function sentenceAt(spans: readonly SentenceSpan[], pos: number): number {
  for (let i = 0; i < spans.length; i++) if (pos < spans[i]!.end) return pos >= spans[i]!.start ? i : -1;
  return spans.length - 1;
}

const STOP = new Set(
  "the and for with that this are was its your you our from into than then not but can has have will more also their they them who what which when how all any per via".split(" "),
);

function keyTokens(s: string): string[] {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => /\d/.test(t) || (t.length > 2 && !STOP.has(t)));
}

/**
 * The sentence each claim talks about: the one sharing the largest share of the claim's key words (at least half),
 * else null. Claims paraphrase, so this is overlap, not a substring search.
 */
export function locateClaims(claims: readonly { id: string; claim: string }[], text: string, spans: readonly SentenceSpan[]): Map<string, number | null> {
  const bags = spans.map((s) => new Set(keyTokens(text.slice(s.start, s.end))));
  const out = new Map<string, number | null>();
  for (const c of claims) {
    const toks = [...new Set(keyTokens(c.claim))];
    let best: number | null = null;
    let bestScore = 0;
    if (toks.length) {
      bags.forEach((bag, i) => {
        const score = toks.filter((t) => bag.has(t)).length / toks.length;
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      });
    }
    out.set(c.id, bestScore >= 0.5 ? best : null);
  }
  return out;
}

export interface NumberedClaim<C> {
  claim: C;
  /** 1-based, in reading order: claims placed in the text first, by sentence, then the unplaced ones. */
  n: number;
  sentence: number | null;
}

/** Number claims by where they sit in the text. */
export function numberClaims<C extends { id: string }>(claims: readonly C[], located: ReadonlyMap<string, number | null>): NumberedClaim<C>[] {
  return claims
    .map((claim, i) => ({ claim, i, sentence: located.get(claim.id) ?? null }))
    .sort((a, b) => (a.sentence ?? Infinity) - (b.sentence ?? Infinity) || a.i - b.i)
    .map(({ claim, sentence }, k) => ({ claim, n: k + 1, sentence }));
}

export type ProofPiece =
  | { kind: "equal" | "insert" | "delete"; text: string; sentence: number }
  | { kind: "fold"; text: string; words: number }
  | { kind: "marker"; numbers: number[]; sentence: number };

/**
 * Cut diff segments at sentence edges of the after-text (`spans` of the text that equal + insert + fold rebuild), tag
 * each piece with its sentence, and put a marker right after the words of every sentence that has numbered claims.
 * A marker whose sentence sits inside a fold follows the fold.
 */
export function proofPieces(segments: readonly ProofSegment[], spans: readonly SentenceSpan[], markers: ReadonlyMap<number, number[]>): ProofPiece[] {
  const out: ProofPiece[] = [];
  const placed = new Set<number>();
  const cuts = [...new Set(spans.flatMap((s) => [s.start, s.contentEnd]))].sort((a, b) => a - b);
  const markerAfter = (lo: number, hi: number) => {
    spans.forEach((s, i) => {
      if (placed.has(i) || !markers.has(i) || s.contentEnd <= lo || s.contentEnd > hi) return;
      placed.add(i);
      out.push({ kind: "marker", numbers: markers.get(i)!, sentence: i });
    });
  };
  let pos = 0;
  for (const seg of segments) {
    if (seg.type === "delete") {
      out.push({ kind: "delete", text: seg.text, sentence: sentenceAt(spans, pos) });
      continue;
    }
    const end = pos + seg.text.length;
    if (seg.type === "fold") {
      out.push({ kind: "fold", text: seg.text, words: seg.words });
      markerAfter(pos, end);
      pos = end;
      continue;
    }
    let at = pos;
    for (const cut of [...cuts.filter((c) => c > pos && c < end), end]) {
      out.push({ kind: seg.type, text: seg.text.slice(at - pos, cut - pos), sentence: sentenceAt(spans, at) });
      markerAfter(at, cut);
      at = cut;
    }
    pos = end;
  }
  return out;
}
