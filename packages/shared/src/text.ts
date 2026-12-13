/**
 * Pure text utilities (no I/O, no `node:` imports — this module is also bundled into the browser app).
 *
 * Conventions:
 * - "normalized for match" text is whitespace-collapsed, punctuation-folded (curly quotes, dashes, nbsp)
 *   and lowercased. It is only ever used for comparisons, never written back to content.
 * - Markdown helpers are best-effort and tuned for the turndown + GFM output our crawler produces
 *   (ATX headings, inline links, pipe tables, fenced code).
 */

/* ------------------------------------------------------------------ */
/* Normalization                                                       */
/* ------------------------------------------------------------------ */

/** Collapse every whitespace run (incl. newlines, tabs, nbsp) to a single space and trim. */
export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

const PUNCT_FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "′": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "″": '"',
  "«": '"',
  "»": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  "−": "-",
  " ": " ",
  " ": " ",
  "…": "...",
};
const PUNCT_FOLD_RE = /[‘’‚‛′“-‟″«»‐-―−  …​-‍⁠﻿]/g;

/** Fold typographic punctuation to ASCII (curly quotes → straight, en/em dashes → "-", nbsp → space, zero-width chars removed). */
export function foldPunctuation(s: string): string {
  return s.replace(PUNCT_FOLD_RE, (c) => PUNCT_FOLD[c] ?? "");
}

/** normalizeWhitespace + NFKC + curly quotes → straight, dashes (–—) → "-", nbsp → space, lowercase. */
export function normalizeForMatch(s: string): string {
  return normalizeWhitespace(foldPunctuation(s.normalize("NFKC"))).toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Markdown helpers                                                    */
/* ------------------------------------------------------------------ */

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Tracks fenced-code state line by line. Returns true when `line` is a fence delimiter or inside a fence. */
function makeFenceTracker(): (line: string) => boolean {
  let open: string | null = null;
  return (line: string) => {
    const m = FENCE_RE.exec(line);
    if (open === null) {
      if (m) {
        open = m[1]!;
        return true;
      }
      return false;
    }
    if (m && m[1]![0] === open[0] && m[1]!.length >= open.length && line.trim() === m[1]) {
      open = null;
    }
    return true;
  };
}

/**
 * Replace fenced code blocks and inline code spans with spaces (newlines preserved) so the result has the
 * same length/offsets as the input. Used to avoid treating code samples as links/headings.
 */
export function maskMarkdownCode(md: string): string {
  const isCode = makeFenceTracker();
  const lines = md.split("\n").map((line) => (isCode(line) ? " ".repeat(line.length) : line));
  // Inline code spans never cross a blank line, so a stray backtick can't mask whole paragraphs (and their links).
  return lines.join("\n").replace(/(`+)(?!`)((?:[^\n]|\n(?![ \t]*\n))*?[^`])\1(?!`)/g, (m) => m.replace(/[^\n]/g, " "));
}

const LINK_TARGET = String.raw`\((?:<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)`;
const IMAGE_RE = new RegExp(String.raw`!\[([^\]\n]*)\]` + LINK_TARGET, "g");
const LINK_RE = new RegExp(String.raw`\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]` + LINK_TARGET, "g");
const AUTOLINK_RE = /<((?:https?|mailto):[^>\s]+)>/gi;
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g;
const ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!|~<>"'])/g;

/** Strip inline Markdown syntax from a single line/fragment: images → alt, links → text, emphasis, code ticks, tags, escapes. */
export function stripInlineMarkdown(s: string): string {
  return s
    .replace(IMAGE_RE, "$1")
    .replace(LINK_RE, "$1")
    .replace(AUTOLINK_RE, "$1")
    .replace(HTML_TAG_RE, "")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/\*(?=\S)([^*\n]*?\S)\*/g, "$1")
    .replace(/(^|[^\p{L}\p{N}_\\])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, "$1$2")
    .replace(ESCAPE_RE, "$1");
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HR_RE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

/** Markdown → plain text: drops link URLs, emphasis, heading hashes, list/quote markers, table pipes, fences. */
export function stripMarkdown(md: string): string {
  const isCode = makeFenceTracker();
  const out: string[] = [];
  for (const raw of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE_RE.test(raw) && isCode(raw)) {
      // fence delimiter line (opening or closing) — drop it, keep code content lines below
      continue;
    }
    if (isCode(raw)) {
      out.push(raw.trimEnd());
      continue;
    }
    if (raw.includes("|") && TABLE_SEPARATOR_RE.test(raw)) continue;
    if (HR_RE.test(raw)) continue;
    let line = raw;
    const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)/.exec(line);
    if (heading) line = line.slice(heading[0].length).replace(/[ \t]+#+[ \t]*$/, "");
    line = line.replace(/^\s*(?:>\s?)+/, "");
    line = line.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    line = line.replace(/(?<!\\)\|/g, " ");
    line = stripInlineMarkdown(line);
    out.push(line.replace(/[ \t]+/g, " ").trim());
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Canonical form used by containsVerbatim: removes Markdown syntax differences (emphasis markers, brackets,
 * link targets, heading/list/quote markers, table pipes, escapes) before normalizeForMatch.
 */
function canonicalForVerbatim(s: string): string {
  const t = s
    .replace(IMAGE_RE, "$1")
    .replace(new RegExp(String.raw`\]` + LINK_TARGET, "g"), "]")
    .replace(AUTOLINK_RE, "$1")
    .replace(HTML_TAG_RE, " ")
    .replace(ESCAPE_RE, "$1")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-+][ \t]+)+/gm, "")
    .replace(/[*_[\]`~]/g, "")
    .replace(/\|/g, " ");
  return normalizeForMatch(t);
}

/**
 * Whitespace/typography/markdown-tolerant substring test. Both sides are canonicalized the same way
 * (normalizeForMatch after stripping `*`, `_`, `[`, `]`, `(url)` link targets, heading/list markers and
 * table pipes), so "**Maintouch** [integrates](https://x) with HubSpot" matches "Maintouch integrates with HubSpot".
 * Empty quotes and quotes that cut through a numeric value never match.
 */
export function containsVerbatim(haystack: string, needle: string): boolean {
  const n = canonicalForVerbatim(needle);
  if (!n) return false;
  const page = canonicalForVerbatim(haystack);
  for (let start = page.indexOf(n); start !== -1; start = page.indexOf(n, start + 1)) {
    // "5 months" inside "15 months", or "costs $15" at the start of "$15,000".
    if (/^\d/.test(n) && /(?:\d[.,]?|[$€£¥₹])$/.test(page.slice(Math.max(0, start - 2), start))) continue;
    const end = start + n.length;
    if (/\d$/.test(n) && /^(?:\d|[.,]\d|[%+]|[kmbx]\b)/.test(page.slice(end, end + 3))) continue;
    return true;
  }
  return false;
}

export interface MdLink {
  text: string;
  href: string;
}

function isEscaped(s: string, i: number): boolean {
  let n = 0;
  for (let j = i - 1; j >= 0 && s[j] === "\\"; j--) n++;
  return n % 2 === 1;
}

/** Index of the `]` matching the `[` at `open`, honoring nesting/escapes; -1 if none before a blank line. */
function findClosingBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\n" && s[i + 1] === "\n") return -1;
    if (isEscaped(s, i)) continue;
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Parse an inline link target starting at the `(` at `paren`. Returns href and the index after `)`. */
function parseLinkTarget(s: string, paren: number): { href: string; end: number } | null {
  let i = paren + 1;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  if (s[i] === "\n") {
    i++;
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  }
  let href = "";
  if (s[i] === "<") {
    const close = s.indexOf(">", i + 1);
    if (close < 0 || s.slice(i + 1, close).includes("\n")) return null;
    href = s.slice(i + 1, close);
    i = close + 1;
  } else {
    const start = i;
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (/\s/.test(c)) break;
      if (c === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    href = s.slice(start, i);
  }
  while (i < s.length && /[ \t\n]/.test(s[i]!)) i++;
  const q = s[i];
  if (q === '"' || q === "'" || q === "(") {
    const closer = q === "(" ? ")" : q;
    const close = s.indexOf(closer, i + 1);
    if (close < 0) return null;
    i = close + 1;
    while (i < s.length && /[ \t\n]/.test(s[i]!)) i++;
  }
  if (s[i] !== ")") return null;
  return { href: href.replace(ESCAPE_RE, "$1"), end: i + 1 };
}

/**
 * All inline links `[text](href)` (also inside lists/tables, with optional titles and `<...>` targets) plus
 * `<https://...>` autolinks, in document order. Images `![..](..)` are ignored (a linked image
 * `[![alt](img)](href)` yields one link with text "alt"). Links inside code are ignored.
 */
export function extractMarkdownLinks(md: string): MdLink[] {
  const masked = maskMarkdownCode(md);
  const found: { pos: number; link: MdLink }[] = [];
  const consumed: [number, number][] = [];
  let i = 0;
  while (i < masked.length) {
    const open = masked.indexOf("[", i);
    if (open < 0) break;
    if (isEscaped(masked, open)) {
      i = open + 1;
      continue;
    }
    const isImage = open > 0 && masked[open - 1] === "!" && !isEscaped(masked, open - 1);
    const close = findClosingBracket(masked, open);
    if (close < 0 || masked[close + 1] !== "(") {
      i = open + 1;
      continue;
    }
    // Offsets are identical in `md` and `masked`; parse the target from the original text.
    const target = parseLinkTarget(md, close + 1);
    if (!target) {
      i = open + 1;
      continue;
    }
    if (!isImage) {
      const text = normalizeWhitespace(stripInlineMarkdown(md.slice(open + 1, close)));
      found.push({ pos: open, link: { text, href: target.href.trim() } });
    }
    consumed.push([open, target.end]);
    i = target.end;
  }
  for (const m of masked.matchAll(AUTOLINK_RE)) {
    if (/^mailto:/i.test(m[1]!) || consumed.some(([a, b]) => m.index >= a && m.index < b)) continue;
    found.push({ pos: m.index, link: { text: m[1]!, href: m[1]! } });
  }
  return found.sort((a, b) => a.pos - b.pos).map((f) => f.link);
}

/* ------------------------------------------------------------------ */
/* URLs                                                                */
/* ------------------------------------------------------------------ */

/** Minimal structural type for the WHATWG URL global (present in browsers and Node; not in the ES lib typings). */
interface WhatwgUrl {
  protocol: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
}
type WhatwgUrlCtor = new (input: string, base?: string) => WhatwgUrl;

function parseUrl(input: string, base?: string): WhatwgUrl | null {
  const Ctor = (globalThis as unknown as { URL?: WhatwgUrlCtor }).URL;
  if (!Ctor) throw new Error("WHATWG URL global is not available in this runtime");
  try {
    return base === undefined ? new Ctor(input) : new Ctor(input, base);
  } catch {
    return null;
  }
}

const TRACKING_PARAM_RE =
  /^(?:utm_[a-z0-9_]+|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|yclid|twclid|ttclid|li_fat_id|mc_cid|mc_eid|_hsenc|_hsmi|__hstc|__hssc|__hsfp|hsctatracking|hsa_[a-z0-9_]+|_ga|_gl|igshid|ref|ref_src|ref_url|oly_anon_id|oly_enc_id|vero_id|vero_conv|s_cid|mkt_tok)$/i;

const NON_HTTP_SCHEME_RE = /^(?:mailto|tel|sms|javascript|data|ftp|file|about|blob):/i;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Resolve `href` against `base` and canonicalize: absolute http(s) URL, lowercase host, default port dropped,
 * hash removed, tracking query params (utm_*, gclid, fbclid, ...) removed (other params kept in order),
 * trailing slash removed except for the root path. Returns null for mailto:/tel:/javascript:/data: etc.,
 * empty hrefs, and unparseable input.
 */
export function normalizeUrl(href: string, base: string): string | null {
  const raw = href.trim();
  if (!raw || NON_HTTP_SCHEME_RE.test(raw)) return null;
  const u = parseUrl(raw, base || undefined);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
  let path = u.pathname || "/";
  if (path.length > 1) path = path.replace(/\/+$/, "") || "/";
  const params = u.search
    .replace(/^\?/, "")
    .split("&")
    .filter((p) => p.length > 0 && !TRACKING_PARAM_RE.test(safeDecode(p.split("=")[0] ?? "")));
  const search = params.length > 0 ? `?${params.join("&")}` : "";
  const port = u.port ? `:${u.port}` : "";
  return `${u.protocol}//${u.hostname.toLowerCase()}${port}${path}${search}`;
}

function stripWww(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

/**
 * True when `url` (absolute, or relative — resolved against siteOrigin) is http(s) on the same host as
 * `siteOrigin`, ignoring a leading "www.". Other subdomains (docs., app.) count as external.
 */
export function isInternalUrl(url: string, siteOrigin: string): boolean {
  const site = parseUrl(siteOrigin);
  if (!site) return false;
  const raw = url.trim();
  if (!raw || NON_HTTP_SCHEME_RE.test(raw)) return false;
  const u = parseUrl(raw, siteOrigin);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return false;
  return stripWww(u.hostname) === stripWww(site.hostname);
}

/**
 * Comparison key for URL equivalence: normalizeUrl + www-insensitive host. Falls back to the trimmed,
 * lowercased input when it cannot be normalized.
 */
export function urlKey(href: string, base: string): string {
  const n = normalizeUrl(href, base);
  if (!n) return href.trim().toLowerCase();
  return n.replace(/^(https?:\/\/)www\./i, "$1");
}

/* ------------------------------------------------------------------ */
/* Headings & tokens                                                   */
/* ------------------------------------------------------------------ */

/** ATX headings (`#`..`######`) outside fenced code; text has inline Markdown stripped and closing hashes removed. */
export function extractHeadings(md: string): { level: number; text: string }[] {
  const isCode = makeFenceTracker();
  const out: { level: number; text: string }[] = [];
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (isCode(line)) continue;
    const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m) continue;
    const text = normalizeWhitespace(stripInlineMarkdown((m[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "")));
    if (!text) continue;
    out.push({ level: m[1]!.length, text });
  }
  return out;
}

const STOPWORDS = new Set(
  (
    "a about above after again against all also am an and any are aren as at be because been before being below " +
    "between both but by can cannot could couldn did didn do does doesn doing don down during each else etc every " +
    "few for from further get gets got had hadn has hasn have haven having he her here hers herself him himself his " +
    "how i if in into is isn it its itself just let me more most much must my myself no nor not now of off on once " +
    "only or other others our ours ourselves out over own per same shall she should shouldn so some such than that " +
    "the their theirs them themselves then there these they this those through to too under until up upon us very " +
    "via vs versus was wasn we were weren what whats when where whether which while who whom whose why will with " +
    "within without won would wouldn yes yet you your yours yourself yourselves"
  ).split(" "),
);

/** Very small English singularizer: "strategies"→"strategy", "processes"→"process", "searches"→"search", "pages"→"page". */
function singularize(w: string): string {
  if (w.length <= 3 || !/^[a-z]+$/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("sses")) return w.slice(0, -2);
  if (/(?:ches|shes|xes|zes)$/.test(w)) return w.slice(0, -2);
  if (/(?:ss|us|is|ous)$/.test(w)) return w;
  if (w.endsWith("s")) return w.slice(0, -1);
  return w;
}

/**
 * Lowercased word tokens (runs of letters/digits after punctuation folding), possessive "'s" removed,
 * English stopwords and ASCII single letters dropped, simple English plural stripping.
 * Dictionary segmentation handles scripts that do not routinely separate words with spaces.
 * Combining marks stay attached to their letters. Order and duplicates are preserved.
 */
export function tokenize(s: string): string[] {
  const text = normalizeForMatch(s).replace(/'s\b/g, "").replace(/'/g, "");
  const out: string[] = [];
  const words = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(text)
    ? Array.from(new Intl.Segmenter("und", { granularity: "word" }).segment(text))
      .filter((part) => part.isWordLike).flatMap((part) => part.segment.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    : text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  for (const word of words) {
    if (STOPWORDS.has(word)) continue;
    if (/^[a-z]$/.test(word)) continue;
    const singular = singularize(word);
    if (STOPWORDS.has(singular)) continue;
    out.push(singular);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* SHA-256 (pure, synchronous)                                         */
/* ------------------------------------------------------------------ */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/** UTF-8 encode (lone surrogates → U+FFFD, matching TextEncoder). */
function utf8Encode(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else cp = 0xfffd;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Lowercase hex SHA-256 of the UTF-8 encoding of `s`. Pure TypeScript, synchronous. */
export function sha256Hex(s: string): string {
  const bytes = utf8Encode(s);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
  bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let t = 0; t < 16; t++) {
      const j = off + t * 4;
      w[t] = ((bytes[j]! << 24) | (bytes[j + 1]! << 16) | (bytes[j + 2]! << 8) | bytes[j + 3]!) >>> 0;
    }
    for (let t = 16; t < 64; t++) {
      const w15 = w[t - 15]!;
      const w2 = w[t - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) >>> 0;
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[t]! + w[t]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  let hex = "";
  for (const word of h) hex += word.toString(16).padStart(8, "0");
  return hex;
}
