/**
 * How a page document is laid out as a file in a content repository (local mirror and remote GitHub alike):
 * `content/<path>.md` with a small YAML front matter (url, title) followed by the rendered page Markdown.
 */

export const DEFAULT_CONTENT_DIR = "content";

/** "/blogs/foo" → "content/blogs/foo.md"; "/" → "content/index.md"; "/docs/" → "content/docs/index.md". */
export function contentPathFor(pagePath: string, contentDir = DEFAULT_CONTENT_DIR): string {
  let p = pagePath.split(/[?#]/)[0] ?? "";
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep the raw path when it is not valid percent-encoding
  }
  const trailingSlash = p.endsWith("/");
  const segments = p
    .split("/")
    .map((s) => s.trim().normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^\.+/, "").replace(/^-+|-+$/g, ""))
    .filter((s) => s.length > 0);
  if (segments.length === 0) segments.push("index");
  else if (trailingSlash) segments.push("index");
  const last = segments.pop()!;
  const file = last.toLowerCase().endsWith(".md") ? last : `${last}.md`;
  const dir = contentDir.replace(/^\/+|\/+$/g, "");
  return [dir, ...segments, file].filter((s) => s.length > 0).join("/");
}

/** File bytes for a page document: front matter + body + trailing newline. */
export function renderContentFile(page: { url: string; title: string }, body: string): string {
  return `---\nurl: ${JSON.stringify(page.url)}\ntitle: ${JSON.stringify(page.title)}\n---\n\n${body}\n`;
}

/** End of a leading YAML/TOML metadata block, including the closing delimiter's newline. */
function frontMatterEnd(file: string): number {
  const opening = /^\uFEFF?(---|\+\+\+)\r?\n/.exec(file);
  if (!opening) return 0;
  const remaining = file.slice(opening[0].length);
  for (const closing of remaining.matchAll(/^(---|\+\+\+)[ \t]*(?:\r?\n|$)/gm)) {
    if (closing[1] === opening[1]) return opening[0].length + closing.index + closing[0].length;
  }
  return 0;
}

/** Inverse of renderContentFile (front matter removed, single trailing newline dropped). */
export function stripFrontMatter(file: string): string {
  const end = frontMatterEnd(file);
  const body = end ? file.slice(end).replace(/^\r?\n/, "") : file;
  return body.replace(/\r?\n$/, "");
}

/** Replace remote page prose while preserving its CMS metadata, separator and newline convention. */
export function replaceContentBody(original: string, body: string): string {
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const end = frontMatterEnd(original);
  const separator = end ? /^(?:[ \t]*\r?\n)*/.exec(original.slice(end))![0] : "";
  let prefix = end ? original.slice(0, end) + separator : original.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (end && !prefix.endsWith("\n")) prefix += newline;
  const content = body.replace(/\r\n?|\n/g, newline);
  const suffix = original.endsWith("\n") && !content.endsWith("\n") ? newline : "";
  return prefix + content + suffix;
}

/** Last meaningful path segment, lowercased to [a-z0-9-], max 40 chars ("home" for "/"). */
export function pageSlug(pagePath: string): string {
  const seg = pagePath.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? "";
  const slug = seg
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "home";
}

export const shortRunId = (runId: string): string => runId.replace(/-/g, "").slice(0, 8);

/** `refresh/<slug>-<shortRunId>` */
export function refreshBranchName(pagePath: string, runId: string): string {
  return `refresh/${pageSlug(pagePath)}-${shortRunId(runId)}`;
}

/** `revert/<slug>-<shortRunId>` (remote mode revert PR branch). */
export function revertBranchName(pagePath: string, runId: string): string {
  return `revert/${pageSlug(pagePath)}-${shortRunId(runId)}`;
}

/** Commit-message trailers shared by both GitHub modes (searchable with `git log --grep`). */
export function trailers(fields: { runId: string; idempotencyKey: string; revisionHash?: string; event: "publish" | "rollback" }): string {
  const lines = [
    `Maintouch-Run-Id: ${fields.runId}`,
    `Maintouch-Idempotency-Key: ${fields.idempotencyKey}`,
    `Maintouch-Event: ${fields.event}`,
  ];
  if (fields.revisionHash) lines.push(`Maintouch-Revision: ${fields.revisionHash}`);
  return lines.join("\n");
}

export function hunkSummaryLines(hunks: { changeType: string; anchor: string; rationale: string }[]): string[] {
  return hunks.map((h) => `- [${h.changeType}] #${h.anchor}: ${h.rationale.replace(/\s+/g, " ").trim().slice(0, 160)}`);
}

export function firstLine(s: string, max = 72): string {
  const line = (s.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
