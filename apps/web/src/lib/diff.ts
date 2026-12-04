/**
 * Word-level diff for the Approval Inbox's proof view (struck deletions, underlined insertions).
 *
 * Pure and dependency-free. Pipeline:
 *   1. `tokenize` splits text into word, whitespace-run, URL and single-punctuation tokens (they concatenate back to
 *      the input exactly).
 *   2. `diffTokens` trims the common prefix/suffix, then runs Myers' O((N+M)·D) shortest-edit-script over the rest.
 *      Past `maxEdits` it gives up on alignment and reports the middle as one replacement, so huge rewrites stay fast.
 *   3. `cleanupSemantic` folds short equalities that sit between two changes into the change (diff-match-patch's
 *      criterion: equality length ≤ the larger side of the change on both its left and its right). Without it a
 *      rewritten sentence reads as confetti: every shared "the" and space would split the marks.
 *   4. Each change run is normalised to one deletion followed by one insertion (how an editor marks a proof).
 */

export type DiffOpType = "equal" | "insert" | "delete";

export interface DiffOp {
  type: DiffOpType;
  text: string;
}

export interface WordDiffOptions {
  /** Merge short equalities between changes into the change (default true). */
  cleanup?: boolean;
  /** Give up on alignment beyond this many token edits and report a whole replacement (default 2000). */
  maxEdits?: number;
}

const TOKEN_RE =
  /https?:\/\/[^\s)\]>"'<]+|[\p{L}\p{N}]+(?:(?:['’-]|[.,](?=\p{N}))[\p{L}\p{N}]+)*|\s+|[\s\S]/gu;

/** Word, whitespace-run, URL and single-symbol tokens. `tokenize(s).join("") === s`. */
export function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

/** Adjacent ops of one type merged, empty ops dropped. */
function pushOp(ops: DiffOp[], type: DiffOpType, text: string): void {
  if (!text) return;
  const last = ops[ops.length - 1];
  if (last && last.type === type) last.text += text;
  else ops.push({ type, text });
}

/**
 * Myers' greedy shortest edit script over a[lo..] / b[lo..] (already prefix/suffix-trimmed). Returns the edits in
 * forward order, or null when the edit distance exceeds maxEdits. Keeps one snapshot of V per round, sized to the
 * diagonals that round can read, so memory is O(D²) rather than O(D·(N+M)).
 */
function myers(a: readonly string[], b: readonly string[], maxEdits: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const limit = Math.min(max, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;

  for (let d = 0; d <= limit; d++) {
    // Snapshot of V as round d reads it: diagonals k-1/k+1 for k in [-d, d] → [-d-1, d+1].
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;

  // Backtrack from (n, m) through the snapshots, collecting edits in reverse.
  const rev: { type: DiffOpType; token: string }[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const snap = trace[d]!;
    const at = (k: number) => snap[k + d + 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ type: "equal", token: a[x - 1]! });
      x--;
      y--;
    }
    if (down) {
      rev.push({ type: "insert", token: b[y - 1]! });
      y--;
    } else {
      rev.push({ type: "delete", token: a[x - 1]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ type: "equal", token: a[x - 1]! });
    x--;
    y--;
  }

  const ops: DiffOp[] = [];
  for (let i = rev.length - 1; i >= 0; i--) pushOp(ops, rev[i]!.type, rev[i]!.token);
  return ops;
}

/** Token-level edit script: equal / delete / insert ops whose texts rebuild both inputs. */
export function diffTokens(a: readonly string[], b: readonly string[], maxEdits = 2000): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const ops: DiffOp[] = [];
  pushOp(ops, "equal", a.slice(0, pre).join(""));
  if (midA.length === 0) pushOp(ops, "insert", midB.join(""));
  else if (midB.length === 0) pushOp(ops, "delete", midA.join(""));
  else {
    const mid = myers(midA, midB, maxEdits);
    if (mid) for (const op of mid) pushOp(ops, op.type, op.text);
    else {
      pushOp(ops, "delete", midA.join(""));
      pushOp(ops, "insert", midB.join(""));
    }
  }
  pushOp(ops, "equal", a.slice(a.length - suf).join(""));
  return ops;
}

/** Rewrite every run of consecutive changes as one deletion then one insertion. */
function normalizeRuns(ops: readonly DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  let del = "";
  let ins = "";
  const flush = () => {
    pushOp(out, "delete", del);
    pushOp(out, "insert", ins);
    del = "";
    ins = "";
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      pushOp(out, "equal", op.text);
    } else if (op.type === "delete") del += op.text;
    else ins += op.text;
  }
  flush();
  return out;
}

/**
 * Absorb short equalities sandwiched between changes (diff-match-patch's semantic criterion), then normalise each
 * change run to delete-then-insert. Lossless: the ops still rebuild both texts.
 */
export function cleanupSemantic(input: readonly DiffOp[]): DiffOp[] {
  let ops = normalizeRuns(input);
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 1; i < ops.length - 1; i++) {
      const eq = ops[i]!;
      if (eq.type !== "equal") continue;
      const side = (from: number, step: 1 | -1) => {
        let del = 0;
        let ins = 0;
        for (let j = from; j >= 0 && j < ops.length && ops[j]!.type !== "equal"; j += step) {
          if (ops[j]!.type === "delete") del += ops[j]!.text.length;
          else ins += ops[j]!.text.length;
        }
        return Math.max(del, ins);
      };
      const left = side(i - 1, -1);
      const right = side(i + 1, 1);
      if (left > 0 && right > 0 && eq.text.length <= left && eq.text.length <= right) {
        ops = normalizeRuns([...ops.slice(0, i), { type: "delete", text: eq.text }, { type: "insert", text: eq.text }, ...ops.slice(i + 1)]);
        changed = true;
        break;
      }
    }
  }
  return ops;
}

/** How good a place the gap between `one` and `two` is for an edit to start or end (diff-match-patch's scale). */
function boundaryScore(one: string, two: string): number {
  if (!one || !two) return 6;
  const a = one.charAt(one.length - 1);
  const b = two.charAt(0);
  const aSpace = /\s/.test(a);
  const bSpace = /\s/.test(b);
  if ((aSpace && /\n\s*\n$/.test(one)) || /^\r?\n\r?\n/.test(two)) return 5;
  if (a === "\n" || b === "\n") return 4;
  if (/[.!?;:]/.test(a) && bSpace) return 3;
  if (aSpace || bSpace) return 2;
  if (!/[\p{L}\p{N}]/u.test(a) || !/[\p{L}\p{N}]/u.test(b)) return 1;
  return 0;
}

const isSurrogate = (s: string) => {
  const c = s.charCodeAt(0);
  return c >= 0xd800 && c <= 0xdfff;
};

/**
 * Slide each lone insertion/deletion that sits between two equalities to the best boundary (sentence end, space,
 * punctuation), e.g. `changes{+. New sentence+}.` becomes `changes.{+ New sentence.+}`. Lossless.
 */
export function shiftToBoundaries(input: readonly DiffOp[]): DiffOp[] {
  const ops = input.map((o) => ({ ...o }));
  for (let i = 1; i < ops.length - 1; i++) {
    const prev = ops[i - 1]!;
    const edit = ops[i]!;
    const next = ops[i + 1]!;
    if (prev.type !== "equal" || next.type !== "equal" || edit.type === "equal") continue;
    let eq1 = prev.text;
    let mid = edit.text;
    let eq2 = next.text;
    // Slide fully left first, then walk right one character at a time keeping the best-scoring split.
    let c = 0;
    while (c < eq1.length && c < mid.length && eq1[eq1.length - 1 - c] === mid[mid.length - 1 - c]) c++;
    if (c > 0 && !isSurrogate(mid.slice(-c))) {
      const common = mid.slice(mid.length - c);
      eq1 = eq1.slice(0, eq1.length - c);
      mid = common + mid.slice(0, mid.length - c);
      eq2 = common + eq2;
    }
    let best = { eq1, mid, eq2, score: boundaryScore(eq1, mid) + boundaryScore(mid, eq2) };
    while (eq2 && mid[0] === eq2[0] && !isSurrogate(mid)) {
      eq1 += mid[0];
      mid = mid.slice(1) + eq2[0];
      eq2 = eq2.slice(1);
      const score = boundaryScore(eq1, mid) + boundaryScore(mid, eq2);
      if (score >= best.score) best = { eq1, mid, eq2, score };
    }
    prev.text = best.eq1;
    edit.text = best.mid;
    next.text = best.eq2;
  }
  const out: DiffOp[] = [];
  for (const op of ops) pushOp(out, op.type, op.text);
  return normalizeRuns(out);
}

/** Word-level diff of two texts, ready to render as proof marks. */
export function wordDiff(before: string, after: string, opts: WordDiffOptions = {}): DiffOp[] {
  if (before === after) return before ? [{ type: "equal", text: before }] : [];
  const raw = diffTokens(tokenize(before), tokenize(after), opts.maxEdits ?? 2000);
  return opts.cleanup === false ? normalizeRuns(raw) : shiftToBoundaries(cleanupSemantic(raw));
}

/** Text on the given side of the diff ("before" = equal + delete, "after" = equal + insert). */
export function sideText(ops: readonly DiffOp[], side: "before" | "after"): string {
  const skip: DiffOpType = side === "before" ? "insert" : "delete";
  return ops.filter((o) => o.type !== skip).map((o) => o.text).join("");
}

const isWord = (t: string) => /\S/.test(t);

/** Number of non-whitespace tokens (words and symbols) in a text. */
export function countWords(text: string): number {
  return tokenize(text).filter(isWord).length;
}

/** Words inserted and deleted (non-whitespace tokens). */
export function diffStats(ops: readonly DiffOp[]): { inserted: number; deleted: number } {
  let inserted = 0;
  let deleted = 0;
  for (const op of ops) {
    if (op.type === "insert") inserted += countWords(op.text);
    else if (op.type === "delete") deleted += countWords(op.text);
  }
  return { inserted, deleted };
}

export type ProofSegment = DiffOp | { type: "fold"; text: string; words: number };

/**
 * Collapse long unchanged stretches so the marks are what the eye lands on. An equality with more than `minFold`
 * words keeps `context` words next to each neighbouring change; the middle becomes a `fold` segment carrying the
 * hidden text (render it as equal to expand). A diff with no changes is never folded.
 */
export function foldUnchanged(ops: readonly DiffOp[], context = 14, minFold = 40): ProofSegment[] {
  if (!ops.some((o) => o.type !== "equal")) return [...ops];
  const out: ProofSegment[] = [];
  ops.forEach((op, i) => {
    if (op.type !== "equal") {
      out.push(op);
      return;
    }
    const tokens = tokenize(op.text);
    const wordIdx = tokens.flatMap((t, j) => (isWord(t) ? [j] : []));
    // Equalities are merged, so a neighbour op is always a change: keep context on each side that has one.
    const head = i > 0 ? context : 0;
    const tail = i < ops.length - 1 ? context : 0;
    if (wordIdx.length <= Math.max(minFold, head + tail)) {
      out.push(op);
      return;
    }
    // Token index where the folded middle starts (after `head` words) and ends (before the last `tail` words).
    const start = head > 0 ? wordIdx[head - 1]! + 1 : 0;
    const end = tail > 0 ? wordIdx[wordIdx.length - tail]! : tokens.length;
    const headText = tokens.slice(0, start).join("");
    const midText = tokens.slice(start, end).join("");
    const tailText = tokens.slice(end).join("");
    if (headText) out.push({ type: "equal", text: headText });
    out.push({ type: "fold", text: midText, words: countWords(midText) });
    if (tailText) out.push({ type: "equal", text: tailText });
  });
  return out;
}
