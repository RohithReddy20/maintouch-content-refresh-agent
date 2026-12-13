import { containsVerbatim, maskMarkdownCode, stripMarkdown } from "./text.js";

/** Presentation context only. A neighboring sentence or column never changes a verification. */
export type EvidenceContext =
  | { kind: "passage"; before: string; after: string }
  | { kind: "table"; columns: { header: string; value: string }[] }
  | { kind: "multiple" | "missing" | "formatting" | "unavailable" | "ambiguous_table" };

const MAX_ROW = 1800;
const MAX_NEIGHBOR = 260;

function splitRow(line: string) {
  const raw = line.trim();
  if (!raw.includes("|") || raw.length > MAX_ROW || raw.includes("`")) return [];
  const body = raw.replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  // Keep blank cells in place. A literal escaped pipe must never shift a plan one column.
  return body.split(/(?<!\\)\|/).map(value => value.trim());
}

function tableContext(markdown: string, start: number, row: string): EvidenceContext {
  const unresolved = { kind: "ambiguous_table" } as const;
  const cells = splitRow(row);
  if (cells.length < 2 || cells.length > 10 || !cells[0]) return unresolved;
  let cursor = start;
  const previous = () => {
    if (cursor < 1) return "";
    const end = cursor - 1;
    cursor = markdown.lastIndexOf("\n", end - 1) + 1;
    return markdown.slice(cursor, end).trim();
  };
  for (let i = 0; i < 96; i++) {
    const raw = previous();
    // HTML tables with a column-spanning category become a single cell after crawling.
    // Only accept a complete, named divider. Never pad an uneven row or walk past a new separator.
    if (/^\|[^|]{1,120}\|$/.test(raw) && /[\p{L}]/u.test(raw)) continue;
    const line = splitRow(raw);
    if (line.length !== cells.length) return unresolved;
    if (!line.every(cell => /^:?-{2,}:?$/.test(cell))) continue;
    const headers = splitRow(previous()).map(stripMarkdown);
    if (headers.length !== cells.length) return unresolved;
    if (!headers[0]) headers[0] = "Feature";
    if (headers.some(name => !name || name.length > 180) || new Set(headers).size !== headers.length) return unresolved;
    return { kind: "table", columns: headers.map((header, i) => ({ header, value: stripMarkdown(cells[i]!) })) };
  }
  return unresolved;
}

/** Only expand a single literal hit. Limit prose to its own saved line, without crossing lists or headings. */
export function evidenceContext(markdown: string | undefined, snippet: string): EvidenceContext | null {
  if (markdown === undefined) return { kind: "unavailable" };
  const quote = snippet.trim();
  if (!quote || quote.length > MAX_ROW) return null;
  const index = markdown.indexOf(quote);
  if (index < 0) return { kind: containsVerbatim(markdown, quote) ? "formatting" : "missing" };
  if (markdown.indexOf(quote, index + 1) >= 0) return { kind: "multiple" };
  if (!containsVerbatim(markdown, quote)) return { kind: "missing" };
  if (/\r|\n/.test(quote)) return null;
  const start = index === 0 ? 0 : markdown.lastIndexOf("\n", index - 1) + 1;
  const rest = index + quote.length;
  const newline = markdown.indexOf("\n", rest);
  const end = newline < 0 ? markdown.length : newline;
  const line = markdown.slice(start, end);
  if (line.includes("|") && (line.trimStart().startsWith("|") || line.split("|").length >= 3)) {
    if (maskMarkdownCode(markdown).slice(index, rest) !== quote) return null;
    return tableContext(markdown, start, line);
  }
  const before = markdown.slice(Math.max(start, index - MAX_NEIGHBOR), index);
  const after = markdown.slice(rest, Math.min(end, rest + MAX_NEIGHBOR)).trimEnd();
  if (!before.trim() && !after) return null;
  if (maskMarkdownCode(markdown).slice(index, rest) !== quote) return null;
  return {
    kind: "passage",
    before: (index - start > MAX_NEIGHBOR ? "…" : "") + before,
    after: after + (end - rest > MAX_NEIGHBOR ? "…" : ""),
  };
}
