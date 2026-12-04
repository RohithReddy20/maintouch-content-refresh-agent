/**
 * Surgical hunk applier.
 *
 * A hunk replaces one verbatim slice (`originalText`) of a single section's Markdown body with `proposedText`.
 * Insertions (add_aeo_answer, add_internal_link) are expressed as replacing an existing paragraph with that
 * paragraph + the new content; an empty `originalText` (a "blind insert") is always an error.
 *
 * Location is attempted in three tiers, stopping at the first tier that finds any occurrence:
 *   1. "exact"       — byte-for-byte substring of section.markdown
 *   2. "whitespace"  — whitespace runs collapsed on both sides (LLMs re-wrap lines / drop blank lines)
 *   3. "loose"       — additionally folds curly quotes/dashes/nbsp and Markdown backslash escapes
 *                      (turndown writes `1\.`, `\_`, `\*`; LLMs usually drop the backslash)
 * Tiers 2–3 map the normalized match back to exact [start, end) offsets in the original section markdown,
 * so replacement always splices the real text. More than one occurrence in the winning tier = ambiguous.
 */
import type { PageSection, RefreshHunk } from "./schemas.js";
import { sha256Hex } from "./text.js";

export type MatchMode = "exact" | "whitespace" | "loose";

export interface HunkLocation {
  hunkIndex: number;
  anchor: string;
  sectionIndex: number;
  /** Offsets into sections[sectionIndex].markdown (end exclusive). */
  start: number;
  end: number;
  matchMode: MatchMode;
}

export type LocateError = {
  hunkIndex: number;
  reason: "anchor_not_found" | "original_not_found" | "original_ambiguous" | "empty_original" | "overlap";
  detail: string;
};

/* ------------------------------------------------------------------ */
/* Offset-preserving normalization                                     */
/* ------------------------------------------------------------------ */

interface MappedText {
  text: string;
  /** For each char of `text`, the [start, end) range in the source string it came from. */
  starts: number[];
  ends: number[];
}

const LOOSE_FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  "−": "-",
  "…": "...",
};
const ASCII_PUNCT_RE = /[!-/:-@[-`{-~]/;
const WS_RE = /\s/;

function buildMapped(s: string, loose: boolean): MappedText {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (chunk: string, start: number, end: number) => {
    for (const ch of chunk) {
      // `for..of` iterates code points; keep UTF-16 length parity by pushing one entry per code unit.
      for (let k = 0; k < ch.length; k++) {
        starts.push(start);
        ends.push(end);
      }
      text += ch;
    }
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (WS_RE.test(ch)) {
      let j = i + 1;
      while (j < s.length && WS_RE.test(s[j]!)) j++;
      if (text.length > 0) push(" ", i, j);
      i = j;
      continue;
    }
    if (loose && ch === "\\" && i + 1 < s.length && ASCII_PUNCT_RE.test(s[i + 1]!)) {
      push(s[i + 1]!, i, i + 2);
      i += 2;
      continue;
    }
    push(loose ? (LOOSE_FOLD[ch] ?? ch) : ch, i, i + 1);
    i++;
  }
  if (text.endsWith(" ")) {
    text = text.slice(0, -1);
    starts.pop();
    ends.pop();
  }
  return { text, starts, ends };
}

function allIndexesOf(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let from = 0;
  for (;;) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) return out;
    out.push(idx);
    from = idx + 1;
  }
}

type FindResult =
  | { kind: "found"; start: number; end: number; mode: MatchMode }
  | { kind: "ambiguous"; count: number; mode: MatchMode }
  | { kind: "not_found" };

/** Locate `needle` in `hay` using the exact → whitespace → loose tiers described in the module doc. */
export function findSlice(hay: string, needle: string): FindResult {
  const exact = allIndexesOf(hay, needle);
  if (exact.length === 1) return { kind: "found", start: exact[0]!, end: exact[0]! + needle.length, mode: "exact" };
  if (exact.length > 1) return { kind: "ambiguous", count: exact.length, mode: "exact" };
  for (const mode of ["whitespace", "loose"] as const) {
    const loose = mode === "loose";
    const h = buildMapped(hay, loose);
    const n = buildMapped(needle, loose).text;
    if (!n) return { kind: "not_found" };
    const hits = allIndexesOf(h.text, n);
    if (hits.length > 1) return { kind: "ambiguous", count: hits.length, mode };
    if (hits.length === 1) {
      const idx = hits[0]!;
      return { kind: "found", start: h.starts[idx]!, end: h.ends[idx + n.length - 1]!, mode };
    }
  }
  return { kind: "not_found" };
}

function preview(s: string, max = 80): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/* ------------------------------------------------------------------ */
/* Locate / apply                                                      */
/* ------------------------------------------------------------------ */

/**
 * Locate every hunk in its anchor's section. Hunks are processed in index order; a hunk whose located range
 * overlaps an earlier located hunk in the same section gets an "overlap" error (the earlier hunk wins).
 * Touching ranges (a.end === b.start) do not overlap.
 */
export function locateHunks(
  sections: PageSection[],
  hunks: RefreshHunk[],
): { locations: HunkLocation[]; errors: LocateError[] } {
  const locations: HunkLocation[] = [];
  const errors: LocateError[] = [];
  hunks.forEach((hunk, hunkIndex) => {
    if (hunk.originalText.trim() === "") {
      errors.push({
        hunkIndex,
        reason: "empty_original",
        detail: `hunk ${hunkIndex}: originalText is empty — blind inserts are not allowed; replace an existing paragraph with paragraph + new content`,
      });
      return;
    }
    const sectionIndex = sections.findIndex((s) => s.anchor === hunk.anchor);
    const section = sections[sectionIndex];
    if (!section) {
      errors.push({
        hunkIndex,
        reason: "anchor_not_found",
        detail: `hunk ${hunkIndex}: anchor "${hunk.anchor}" does not exist on the page (known: ${sections.map((s) => s.anchor).join(", ")})`,
      });
      return;
    }
    const found = findSlice(section.markdown, hunk.originalText);
    if (found.kind === "not_found") {
      errors.push({
        hunkIndex,
        reason: "original_not_found",
        detail: `hunk ${hunkIndex}: originalText "${preview(hunk.originalText)}" not found in section "${hunk.anchor}"`,
      });
      return;
    }
    if (found.kind === "ambiguous") {
      errors.push({
        hunkIndex,
        reason: "original_ambiguous",
        detail: `hunk ${hunkIndex}: originalText "${preview(hunk.originalText)}" occurs ${found.count}× in section "${hunk.anchor}" (${found.mode} match) — include more context`,
      });
      return;
    }
    const clash = locations.find(
      (l) => l.sectionIndex === sectionIndex && found.start < l.end && l.start < found.end,
    );
    if (clash) {
      errors.push({
        hunkIndex,
        reason: "overlap",
        detail: `hunk ${hunkIndex}: overlaps hunk ${clash.hunkIndex} in section "${hunk.anchor}" (chars ${found.start}-${found.end} vs ${clash.start}-${clash.end})`,
      });
      return;
    }
    locations.push({
      hunkIndex,
      anchor: hunk.anchor,
      sectionIndex,
      start: found.start,
      end: found.end,
      matchMode: found.mode,
    });
  });
  return { locations, errors };
}

/**
 * Apply all locatable, non-overlapping hunks. Within a section, replacements run right-to-left so earlier
 * offsets stay valid. Sections without hunks are returned unchanged (same content, new array).
 */
export function applyHunks(
  sections: PageSection[],
  hunks: RefreshHunk[],
): { sections: PageSection[]; applied: number[]; errors: LocateError[] } {
  const { locations, errors } = locateHunks(sections, hunks);
  const bySection = new Map<number, HunkLocation[]>();
  for (const loc of locations) {
    const list = bySection.get(loc.sectionIndex) ?? [];
    list.push(loc);
    bySection.set(loc.sectionIndex, list);
  }
  const out = sections.map((section, idx) => {
    const locs = bySection.get(idx);
    if (!locs) return section;
    let md = section.markdown;
    for (const loc of [...locs].sort((a, b) => b.start - a.start)) {
      md = md.slice(0, loc.start) + hunks[loc.hunkIndex]!.proposedText + md.slice(loc.end);
    }
    return { ...section, markdown: md };
  });
  return { sections: out, applied: locations.map((l) => l.hunkIndex).sort((a, b) => a - b), errors };
}

/**
 * Render sections back into the crawler's page.markdown layout:
 *   "# {h1}\n\n{intro}\n\n## {heading}\n\n{body}\n\n### {heading}\n\n{body}"
 * Sections are ordered by `order`; the intro (anchor "__intro" / level 1) has no heading line; heading level
 * N renders as N hashes; bodies are trimmed of leading blank lines and trailing whitespace; empty parts are
 * skipped. No trailing newline.
 */
export function renderSectionsMarkdown(h1: string, sections: PageSection[]): string {
  const parts: string[] = [];
  if (h1.trim()) parts.push(`# ${h1.trim()}`);
  for (const s of [...sections].sort((a, b) => a.order - b.order)) {
    const body = s.markdown.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    const isIntro = s.anchor === "__intro" || s.level <= 1;
    if (!isIntro && s.heading.trim()) parts.push(`${"#".repeat(Math.min(6, s.level))} ${s.heading.trim()}`);
    if (body) parts.push(body);
  }
  return parts.join("\n\n");
}

/**
 * Size of a change set relative to the page body.
 *
 * - bodyChars     = Σ section.markdown.length over all sections
 * - replacedChars = Σ originalText.length over *located* hunks (unlocatable/overlapping hunks are ignored)
 * - insertedChars = Σ max(0, proposedText.length − originalText.length) over located hunks
 * - ratio         = (replacedChars + insertedChars) / max(1, bodyChars)
 *                 = Σ max(originalText.length, proposedText.length) / bodyChars
 *
 * So a full-page rewrite (every section replaced by text of similar size) is ≈ 1.0, two edited paragraphs on a
 * long page are small, and pure growth counts (inserting 2,000 chars into a 2,000-char page = 1.0). Range 0..N.
 */
export function diffStats(
  sections: PageSection[],
  hunks: RefreshHunk[],
): { bodyChars: number; replacedChars: number; insertedChars: number; ratio: number } {
  const bodyChars = sections.reduce((n, s) => n + s.markdown.length, 0);
  const { locations } = locateHunks(sections, hunks);
  let replacedChars = 0;
  let insertedChars = 0;
  for (const loc of locations) {
    const h = hunks[loc.hunkIndex]!;
    replacedChars += h.originalText.length;
    insertedChars += Math.max(0, h.proposedText.length - h.originalText.length);
  }
  return { bodyChars, replacedChars, insertedChars, ratio: (replacedChars + insertedChars) / Math.max(1, bodyChars) };
}

/**
 * Stable revision id: sha256 over canonical JSON of [{anchor, originalText, proposedText}] sorted by
 * (anchor, originalText, proposedText). Order-independent (the same set of edits = the same revision) and
 * ignores rationale/evidence/risk metadata.
 */
export function revisionHash(hunks: Pick<RefreshHunk, "anchor" | "originalText" | "proposedText">[]): string {
  const canonical = hunks
    .map((h) => ({ anchor: h.anchor, originalText: h.originalText, proposedText: h.proposedText }))
    .sort((a, b) =>
      a.anchor !== b.anchor
        ? a.anchor < b.anchor
          ? -1
          : 1
        : a.originalText !== b.originalText
          ? a.originalText < b.originalText
            ? -1
            : 1
          : a.proposedText < b.proposedText
            ? -1
            : a.proposedText > b.proposedText
              ? 1
              : 0,
    );
  return sha256Hex(JSON.stringify(canonical));
}

/* ------------------------------------------------------------------ */
/* Unified diff                                                        */
/* ------------------------------------------------------------------ */

type DiffOp = { t: " " | "-" | "+"; line: string };

/** Max LCS table cells before falling back to a coarse "delete all / insert all" for the changed middle. */
const MAX_LCS_CELLS = 16_000_000;

function diffLines(a: string[], b: string[]): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ t: " ", line: a[i]! });
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const n = am.length;
  const m = bm.length;
  if (n * m > MAX_LCS_CELLS) {
    for (const line of am) ops.push({ t: "-", line });
    for (const line of bm) ops.push({ t: "+", line });
  } else {
    // lcs[i][j] = LCS length of am[i..] and bm[j..]
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] =
          am[i] === bm[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        ops.push({ t: " ", line: am[i]! });
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
        ops.push({ t: "-", line: am[i]! });
        i++;
      } else {
        ops.push({ t: "+", line: bm[j]! });
        j++;
      }
    }
    for (; i < n; i++) ops.push({ t: "-", line: am[i]! });
    for (; j < m; j++) ops.push({ t: "+", line: bm[j]! });
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push({ t: " ", line: a[i]! });
  return ops;
}

/**
 * Line-based unified diff (LCS, 3 lines of context) for reports and the approval UI. Returns "" when
 * before === after. Headers are "--- a/{label}" / "+++ b/{label}" (or "--- before" / "+++ after").
 */
export function unifiedDiff(before: string, after: string, label?: string): string {
  if (before === after) return "";
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const ops = diffLines(a, b);
  const ctx = 3;
  // Prefix counts of consumed a/b lines before each op.
  const aBefore: number[] = [];
  const bBefore: number[] = [];
  let ac = 0;
  let bc = 0;
  for (const op of ops) {
    aBefore.push(ac);
    bBefore.push(bc);
    if (op.t !== "+") ac++;
    if (op.t !== "-") bc++;
  }
  const out: string[] = label ? [`--- a/${label}`, `+++ b/${label}`] : ["--- before", "+++ after"];
  let i = 0;
  while (i < ops.length) {
    while (i < ops.length && ops[i]!.t === " ") i++;
    if (i >= ops.length) break;
    const start = Math.max(0, i - ctx);
    let lastChange = i;
    let j = i;
    while (j < ops.length) {
      if (ops[j]!.t !== " ") {
        lastChange = j;
        j++;
        continue;
      }
      let k = j;
      while (k < ops.length && ops[k]!.t === " ") k++;
      if (k >= ops.length || k - j > 2 * ctx) break;
      j = k;
    }
    const stop = Math.min(ops.length, lastChange + ctx + 1);
    const slice = ops.slice(start, stop);
    const aCount = slice.filter((o) => o.t !== "+").length;
    const bCount = slice.filter((o) => o.t !== "-").length;
    const aStart = aCount > 0 ? aBefore[start]! + 1 : aBefore[start]!;
    const bStart = bCount > 0 ? bBefore[start]! + 1 : bBefore[start]!;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.t}${op.line}`);
    i = stop;
  }
  return `${out.join("\n")}\n`;
}
