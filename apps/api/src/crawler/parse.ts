import { randomUUID } from "node:crypto";
import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { strikethrough, tables } from "turndown-plugin-gfm";
import { normalizeUrl, normalizeWhitespace, sha256Hex, urlKey } from "@maintouch/shared";
import {
  ParsedPageSchema,
  type InternalLink,
  type JumpLink,
  type PageSection,
  type ParsedPage,
} from "@maintouch/shared/schemas";
import { isSameCrawlSite } from "./public-url.js";
import { classifyPath, detectLockedSections, lockForPath } from "./classify.js";

/* ------------------------------------------------------------------ */
/* Page markdown layout                                                */
/* ------------------------------------------------------------------ */

/**
 * Canonical page Markdown layout (shared contract with packages/shared hunks.ts `renderSectionsMarkdown`):
 *
 *   parts = []
 *   if h1 !== ""                    → parts.push("# " + h1)
 *   for each section in order:
 *     if section.level >= 2         → parts.push("#".repeat(level) + " " + heading)   // intro (level 1) has no heading line
 *     if section.markdown !== ""    → parts.push(section.markdown)
 *   markdown = parts.join("\n\n")
 *
 * i.e. "# {h1}\n\n{intro}\n\n## {h2}\n\n{body}\n\n### {h3}\n\n{body}". Section bodies are trimmed and never
 * contain leading/trailing blank lines; empty bodies (e.g. an H2 immediately followed by an H3) are skipped
 * rather than rendered as an empty part. The "__intro" section only exists when there is content before the
 * first H2/H3.
 */
export function renderPageMarkdown(h1: string, sections: Pick<PageSection, "heading" | "level" | "markdown">[]): string {
  const parts: string[] = [];
  if (h1) parts.push(`# ${h1}`);
  for (const s of sections) {
    if (s.level >= 2) parts.push(`${"#".repeat(s.level)} ${s.heading}`);
    if (s.markdown !== "") parts.push(s.markdown);
  }
  return parts.join("\n\n");
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export const INTRO_ANCHOR = "__intro";

/** Content containers tried (inside <main>, else <body>) before falling back to the whole <main>. */
export const ARTICLE_CONTAINER_SELECTORS = [
  ".prose",
  "[itemprop='articleBody']",
  ".article-body",
  ".post-content",
  ".entry-content",
] as const;

/** Chrome removed from the content root before conversion. */
const CHROME_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
  "nav",
  "footer",
  "aside",
  "form",
  "input",
  "select",
  "textarea",
  "label",
  "dialog",
  "[role='navigation']",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='banner']",
  "[role='contentinfo']",
  "[role='search']",
  "[aria-hidden='true']",
].join(",");

const CHROME_ID_CLASS_RE = /(^|[\s_-])(cookie|consent|gdpr|newsletter|share-?bar|social-share|breadcrumbs?)([\s_-]|$)/i;

/** H2 sections that are related-content widgets, not page content. */
const RELATED_HEADING_RE =
  /^(you might also like|related (reading|posts|articles|content|resources|stories)|more (posts|articles|stories) like this|keep reading|recommended (reading|posts|articles)|read next)$/i;

const BLOCK_TAGS = new Set([
  "address", "article", "blockquote", "dd", "div", "dl", "dt", "figcaption", "figure", "h1", "h2", "h3", "h4",
  "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre", "section", "table", "ul",
]);

const CTA_BUTTON_RE =
  /^(book (a )?(demo|call)|get (a )?demo|request (a )?demo|get started|start (now|free|for free|your free trial|free trial)|try (it )?(now|free)|sign up|talk to (sales|us)|contact (sales|us))\b/i;

export function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

function toIso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Walk JSON-LD (objects, arrays, @graph) and return the first article-ish datePublished/dateModified. */
function jsonLdMetadata($: cheerio.CheerioAPI, contentUrl: string, canonicalUrl: string) {
  let article = false;
  let headline = "";
  const documentKeys = new Set([urlKey(contentUrl, contentUrl), urlKey(canonicalUrl, contentUrl)]);
  const candidates: Record<string, unknown>[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj["@graph"]) visit(obj["@graph"]);
    // Some listing pages embed articles from their cards in the same graph as the listing.
    const entity = obj.mainEntityOfPage;
    const entityUrl = entity && typeof entity === "object" && "@id" in entity ? entity["@id"] : entity;
    const identity = entityUrl ?? obj.url ?? obj["@id"];
    if (typeof identity === "string" && /^(?:https?:|\/|#)/i.test(identity) && !documentKeys.has(urlKey(identity, contentUrl))) return;
    const types = Array.isArray(obj["@type"]) ? obj["@type"] : [obj["@type"]];
    if (types.some(type => typeof type === "string" &&
      /^(?:https?:\/\/schema\.org\/)?(?:Article|BlogPosting|NewsArticle|TechArticle|ScholarlyArticle)$/i.test(type))) {
      article = true;
      if (!headline && typeof obj.headline === "string") headline = obj.headline;
    }
    if ("datePublished" in obj || "dateModified" in obj) candidates.push(obj);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      visit(JSON.parse($(el).text()));
    } catch {
      /* malformed JSON-LD is ignored */
    }
  });
  const articleRe = /Article|BlogPosting|NewsArticle|Report|WebPage/i;
  const typeOf = (o: Record<string, unknown>) => {
    const t = o["@type"];
    return Array.isArray(t) ? t.join(" ") : typeof t === "string" ? t : "";
  };
  const best = candidates.find((c) => articleRe.test(typeOf(c))) ?? candidates[0];
  return { article, headline, published: toIso(best?.["datePublished"]), modified: toIso(best?.["dateModified"]) };
}

function tidyMarkdown(md: string): string {
  return md
    .replace(/ /g, " ")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain-text approximation of Markdown used for word counts. */
function markdownToPlain(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\((?:\\.|[^)\\])*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, " ")
    .replace(/[*_`|>~]/g, " ");
}

const UNSEGMENTED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });

export function countWords(md: string): number {
  let count = 0;
  for (const token of markdownToPlain(md).split(/\s+/)) {
    if (UNSEGMENTED_SCRIPT.test(token)) {
      for (const segment of wordSegmenter.segment(token)) if (segment.isWordLike) count++;
    } else if (/[\p{L}\p{N}]/u.test(token)) count++;
  }
  return count;
}

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
  });
  td.use([tables, strikethrough]);
  // Text is kept verbatim (no backslash escaping): turndown escapes per text node, which corrupts
  // mid-line text such as "[AI](...)-based" → "\-based" and breaks verbatim hunk/evidence matching.
  td.escape = (s: string) => s;
  td.addRule("listItemCompact", {
    filter: (node) => node.nodeName === "LI",
    replacement: (content, node, options) => {
      const parent = node.parentNode as { nodeName: string; getAttribute(n: string): string | null; children: ArrayLike<unknown> } | null;
      let prefix = `${options.bulletListMarker ?? "-"} `;
      if (parent && parent.nodeName === "OL") {
        const start = parent.getAttribute("start");
        const index = Array.prototype.indexOf.call(parent.children, node);
        prefix = `${start ? Number(start) + index : index + 1}. `;
      }
      const isParagraph = /\n$/.test(content);
      let body = content.replace(/^\n+|\n+$/g, "") + (isParagraph ? "\n" : "");
      body = body.replace(/\n/gm, `\n${" ".repeat(prefix.length)}`);
      return prefix + body + (node.nextSibling ? "\n" : "");
    },
  });
  // GFM table cells: single line, pipes escaped (the plugin's cell rule keeps raw newlines).
  td.addRule("tableCellSingleLine", {
    filter: (node) => node.nodeName === "TH" || node.nodeName === "TD",
    replacement: (content, node) => {
      const siblings = (node.parentNode as { childNodes: ArrayLike<unknown> } | null)?.childNodes ?? [];
      const index = Array.prototype.indexOf.call(siblings, node);
      const cell = content.replace(/\n+/g, " ").replace(/\|/g, "\\|").trim();
      return `${index === 0 ? "| " : " "}${cell} |`;
    },
  });
  return td;
}

let turndownSingleton: TurndownService | null = null;
function turndown(html: string): string {
  turndownSingleton ??= createTurndown();
  return turndownSingleton.turndown(html);
}

interface TextNodeLike {
  type: string;
  data?: string;
  name?: string;
  children?: TextNodeLike[];
}

/** Text content with spaces around block-level elements (cheerio's .text() glues "Title" + "Blurb" → "TitleBlurb"). */
function blockAwareText(node: TextNodeLike): string {
  if (node.type === "text") return node.data ?? "";
  if (node.type !== "tag" && node.type !== "root") return "";
  const inner = (node.children ?? []).map(blockAwareText).join("");
  const name = (node.name ?? "").toLowerCase();
  if (name === "br") return " ";
  return BLOCK_TAGS.has(name) ? ` ${inner} ` : inner;
}

/** Store canonical host aliases consistently and retain HTTPS upgrades. */
function toSiteHost(absUrl: string, siteOrigin: string): string {
  const u = new URL(absUrl);
  const site = new URL(siteOrigin);
  if (u.host === site.host && u.protocol === site.protocol) return absUrl;
  u.host = site.host;
  return normalizeUrl(u.href, u.href) ?? absUrl;
}

/**
 * Decode Cloudflare email obfuscation (`data-cfemail` / `/cdn-cgi/l/email-protection#<hex>`): the first byte is
 * an XOR key for the UTF-8 bytes that follow. Returns null unless the result looks like an email address.
 */
export function decodeCfEmail(hex: string): string | null {
  if (!/^(?:[0-9a-f]{2}){2,}$/i.test(hex)) return null;
  const key = Number.parseInt(hex.slice(0, 2), 16);
  const bytes = new Uint8Array(hex.length / 2 - 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16) ^ key;
  try {
    const out = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Text for an icon-only table cell: explicit label, else common check / x / dash icon geometry (Lucide/Feather). */
function iconLabel(label: string, geometry: string): string | null {
  const l = normalizeWhitespace(label);
  if (l) return l;
  const g = geometry.replace(/\s+/g, " ").trim();
  if (/M ?20 ?6 ?L? ?9 ?17 ?l ?-5 ?-5|20 6 9 17 4 12/i.test(g)) return "✓";
  if (/M ?18 ?6 ?L? ?6 ?18|M ?6 ?6 ?l? ?12 ?12/i.test(g)) return "✗";
  if (/^M ?\d+ ?12 ?h ?\d+$/i.test(g)) return "—";
  return null;
}

/** Ids generated by UI component libraries change between renders and must not become anchors. */
const AUTO_ID_RE = /^(bits-|radix-|headlessui-|react-aria|:r|_r_|mui-|ember\d|ui-id-|svelte-)/i;

// A deploy rotates this cache key even if no article changed. Only recognize
// local static paths in Next's image optimizer, never signed or remote URLs.
const DEPLOYMENT_IMAGE = /^\/_next\/image\?url=(?:%2[Ff][\w.-]+)+&w=\d+&q=\d+&dpl=dpl_[a-zA-Z0-9]{20,40}$/;

/** Check the whole document before removing chrome. Only consider literal jump links
 * with one longer, delimiter-separated match. A real target anywhere vetoes the hint. */
function jumpCandidates($: cheerio.CheerioAPI, baseUrl: string, contentUrl: string) {
  const wanted = new Set<string>();
  const matches = new Map<string, string | null>();
  if (baseUrl.split("#")[0] !== contentUrl.split("#")[0]) return matches;
  $('a[href^="#"]').each((_, el) => {
    const href = $(el).attr("href")!;
    if (/^#[a-z0-9][\w.:-]{2,159}$/i.test(href) && href.toLowerCase() !== "#top") wanted.add(href);
  });
  if (!wanted.size) return matches;
  $("[id], a[name]").each((_, el) => {
    const node = $(el);
    for (const id of [node.attr("id"), node.is("a") && node.attr("name")]) {
      if (!id || id.length > 160) continue;
      wanted.delete("#" + id);
      if (!/^[a-z0-9][\w.:-]+$/i.test(id) || AUTO_ID_RE.test(id)) continue;
      for (const { index } of id.matchAll(/[-_]/g)) {
        const prefix = "#" + id.slice(0, index);
        if (wanted.has(prefix)) matches.set(prefix, matches.has(prefix) ? null : "#" + id);
      }
    }
  });
  for (const href of matches.keys()) if (!wanted.has(href)) matches.delete(href);
  return matches;
}

interface HeadingMarker {
  index: number;
  level: number;
  heading: string;
  rawId: string | null;
  jumpId?: string;
}

/* ------------------------------------------------------------------ */
/* parsePage                                                           */
/* ------------------------------------------------------------------ */

/** Keep directory slashes and honor the first HTML base element when resolving relative links. */
export function documentBaseUrl($: cheerio.CheerioAPI, contentUrl: string): string {
  const href = $("base[href]").first().attr("href");
  if (!href) return contentUrl;
  try {
    const base = new URL(href, contentUrl);
    return base.protocol === "http:" || base.protocol === "https:" ? base.href : contentUrl;
  } catch {
    return contentUrl;
  }
}

/**
 * Parse a server-rendered HTML page into the ParsedPage contract.
 *
 * Content root: the largest article container (`.prose` etc., see ARTICLE_CONTAINER_SELECTORS) inside
 * <main> when it holds real content, a single semantic <article> on an editorial route,
 * otherwise <main> or <body>. Chrome (nav/header/footer/aside, forms, buttons,
 * aria-hidden duplicates, cookie banners, related-post widgets) is removed before conversion.
 */
export function parsePage(html: string, url: string, siteOrigin: string, contentUrl = url): ParsedPage {
  const $ = cheerio.load(html);
  const pageUrl = normalizeUrl(url, url) ?? url;
  const path = new URL(pageUrl).pathname || "/";
  const baseUrl = documentBaseUrl($, contentUrl);
  const jumps = jumpCandidates($, baseUrl, contentUrl);

  /* ---- head metadata ---- */
  const metaDescription = normalizeWhitespace(
    $('meta[name="description"]').attr("content") ?? $('meta[property="og:description"]').attr("content") ?? "",
  );
  const canonicalHref = $('link[rel~="canonical"]').first().attr("href");
  const canonicalUrl = (canonicalHref ? normalizeUrl(canonicalHref, baseUrl) : null) ?? normalizeUrl(contentUrl, contentUrl) ?? pageUrl;
  const ld = jsonLdMetadata($, contentUrl, canonicalUrl);
  const title = normalizeWhitespace($("head title").first().text() || $("title").first().text() ||
    $('meta[property="og:title"]').attr("content") || $('meta[name="twitter:title"]').attr("content") || ld.headline);
  const article = ld.article || $('meta[property="og:type"]').attr("content")?.trim().toLowerCase() === "article";
  const publishedAt =
    toIso($('meta[property="article:published_time"]').attr("content")) ??
    ld.published ??
    toIso($('meta[itemprop="datePublished"]').attr("content")) ??
    toIso($("time[datetime]").first().attr("datetime"));
  const modifiedAt =
    toIso($('meta[property="article:modified_time"]').attr("content")) ??
    ld.modified ??
    toIso($('meta[property="og:updated_time"]').attr("content")) ??
    toIso($('meta[itemprop="dateModified"]').attr("content"));

  /* ---- content root ---- */
  const scope = $("main").first().length ? $("main").first() : $("body").first();
  let root = scope;
  let bestLen = 0;
  for (const sel of ARTICLE_CONTAINER_SELECTORS) {
    scope.find(sel).each((_, el) => {
      const len = normalizeWhitespace($(el).text()).length;
      if (len > bestLen) {
        bestLen = len;
        root = $(el);
      }
    });
    if (bestLen >= 200) break;
  }
  if (bestLen < 200) {
    const articles = scope.find("article");
    const route = classifyPath(new URL(contentUrl).pathname);
    root = articles.length === 1 && (article || route === "blog" || route === "resource") ? articles.first() : scope;
  }
  // A template can put the site masthead in <h1> before the editorial headline.
  const h1El = root.find("h1").first().length ? root.find("h1").first()
    : scope.find("h1").first().length ? scope.find("h1").first() : $("h1").first();
  const h1 = normalizeWhitespace(h1El.text());

  /* ---- strip chrome ---- */
  root.find("*").addBack().contents().filter((_, n) => n.type === "comment").remove();
  // Byline dots drawn entirely with CSS disappear in Markdown. Retain just a
  // space when an empty separator beside a date would join letters or numbers.
  root.find('span[aria-hidden="true"]:empty').each((_, el) => {
    const dot = $(el);
    if (el.prev?.type !== "tag" || el.next?.type !== "tag" || dot.closest("code, pre, a").length) return;
    const left = dot.prev();
    const right = dot.next();
    if (!left.is("time[datetime]") && !right.is("time[datetime]")) return;
    if (/[\p{L}\p{N}]$/u.test(left.text()) && /^[\p{L}\p{N}]/u.test(right.text())) dot.replaceWith(" ");
  });
  // Cloudflare email obfuscation re-keys the "[email protected]" placeholder on every response (content-hash
  // churn, junk /cdn-cgi internal links); restore the address the browser displays as a mailto: link.
  root.find("[data-cfemail]").each((_, el) => {
    const node = $(el);
    const email = decodeCfEmail(node.attr("data-cfemail") ?? "");
    if (!email) node.remove();
    else if (el.tagName.toLowerCase() === "a") node.attr("href", `mailto:${email}`).removeAttr("data-cfemail").text(email);
    else node.replaceWith($("<span></span>").text(email));
  });
  root.find("a[href*='/cdn-cgi/l/email-protection']").each((_, el) => {
    const a = $(el);
    const email = decodeCfEmail((a.attr("href") ?? "").split("#")[1] ?? "");
    if (email) a.attr("href", `mailto:${email}`);
    else a.replaceWith(a.html() ?? "");
  });
  // Comparison tables often mark cells with icons only; keep their meaning before <svg> is stripped.
  root.find("td svg, th svg").each((_, el) => {
    const geometry = $(el)
      .find("path, polyline, line")
      .toArray()
      .map((n) => `${$(n).attr("d") ?? ""} ${$(n).attr("points") ?? ""}`)
      .join(" ");
    const label = iconLabel($(el).attr("aria-label") ?? $(el).find("title").text(), geometry);
    if (label) $(el).replaceWith($("<span></span>").text(label));
  });
  // Email-capture/signup forms are CTA blocks: keep only their CTA submit label (no inputs/fields).
  root.find("form").each((_, el) => {
    const submit = $(el).find("button, input[type='submit']").first();
    const label = normalizeWhitespace(submit.text() || (submit.attr("value") ?? ""));
    if (label && label.length <= 40 && CTA_BUTTON_RE.test(label)) $(el).replaceWith($("<p></p>").text(label));
  });
  root.find(CHROME_SELECTORS).remove();
  // Accordion panels are `hidden` until expanded but hold real content (FAQ answers) — keep those.
  root.find("[hidden]").not("[data-accordion-content], [data-state], [role='region']").remove();
  // Accordion triggers carry the question text; every other button is UI chrome (tabs, carousels, toggles).
  root.find("button[aria-expanded], [data-accordion-trigger]").each((_, el) => {
    $(el).replaceWith(`<span>${$(el).html() ?? ""}</span>`);
  });
  // Keep the label of call-to-action buttons (e.g. "Start now") so CTA blocks stay detectable; drop other UI buttons.
  root.find("button").each((_, el) => {
    const label = normalizeWhitespace($(el).text());
    if (label && label.length <= 40 && CTA_BUTTON_RE.test(label)) $(el).replaceWith($("<span></span>").text(label));
    else $(el).remove();
  });
  root.find("header").filter((_, el) => $(el).find("nav, [role='navigation']").length > 0).remove();
  root
    .find("[id], [class]")
    .filter((_, el) => CHROME_ID_CLASS_RE.test(`${$(el).attr("id") ?? ""} ${$(el).attr("class") ?? ""}`))
    .remove();
  if (h1El.length) root.find("h1").filter((_, el) => el === h1El.get(0)).remove();
  const localAssets = new URL(baseUrl).origin === new URL(contentUrl).origin;
  root.find("img").filter((_, el) => {
    const alt = ($(el).attr("alt") ?? "").trim();
    const src = ($(el).attr("src") ?? "").trim();
    if (localAssets && DEPLOYMENT_IMAGE.test(src)) $(el).attr("src", src.slice(0, src.lastIndexOf("&dpl=")));
    return !alt || !src || src.startsWith("data:");
  }).remove();
  root.find("picture source").remove();

  /* ---- lists that wrap section headings (numbered legal clauses, step cards) become plain blocks ---- */
  root
    .find("li")
    .filter((_, el) => $(el).find("h2, h3, [role='heading']").length > 0)
    .each((_, el) => {
      const li = $(el);
      const list = li.parent("ul, ol");
      if (list.length) list.get(0)!.name = "div";
      el.name = "div";
    });

  /* ---- links: flatten block-bearing anchors (cards) to their text; drop empty anchors ---- */
  root.find("a").each((_, el) => {
    const a = $(el);
    const hasBlock = a.find("*").toArray().some((c) => BLOCK_TAGS.has(c.tagName.toLowerCase()));
    if (hasBlock) {
      const text = normalizeWhitespace(blockAwareText(a.get(0)!));
      a.empty().text(text);
    }
    if (!normalizeWhitespace(a.text()) && a.find("img").length === 0) a.remove();
  });

  /* ---- tables: GFM needs a heading row and element-only rows ---- */
  root.find("table").each((_, el) => {
    const t = $(el);
    t.find("thead, tbody, tfoot, tr").addBack().contents().filter((_, n) => n.type === "text" && !/\S/.test($(n).text())).remove();
    const rows = t.find("tr");
    if (rows.length === 0) {
      t.remove();
      return;
    }
    if (t.find("thead").length === 0) {
      const first = rows.first();
      first.children("td").each((_, td) => {
        td.name = "th";
      });
    }
  });

  /* ---- headings → section markers ---- */
  const markers: HeadingMarker[] = [];
  // Article text and source HTML may legitimately contain marker-like strings or attributes.
  const markerPrefix = `MTSECMARK${randomUUID().replaceAll("-", "")}I`;
  const markerAttribute = `data-mtsec-${markerPrefix.toLowerCase()}`;
  root.find("h1, h2, h3, [role='heading'][aria-level='2'], [role='heading'][aria-level='3']").each((_, el) => {
    const h = $(el);
    if (h.parents("h1, h2, h3, [role='heading']").length > 0) return; // nested heading markup: outer one wins
    h.find("br").replaceWith(" ");
    const text = normalizeWhitespace(h.text());
    if (!text) {
      h.remove();
      return;
    }
    const tag = el.tagName.toLowerCase();
    const ariaLevel = h.attr("aria-level");
    // stray extra H1s are treated as H2 boundaries
    const level = tag === "h3" || (tag !== "h2" && tag !== "h1" && ariaLevel === "3") ? 3 : 2;
    const idCandidate = /^h[1-6]$/.test(tag) ? (h.attr("id") ?? h.find("a[id], span[id]").first().attr("id")) : undefined;
    const rawId = idCandidate && !AUTO_ID_RE.test(idCandidate) ? idCandidate : null;
    const index = markers.length;
    // Offset spans are common on pages with sticky headers. Keep them separate
    // from the editor's existing section keys, even when the two differ.
    const jumpId = rawId ?? (jumps.size ? h.prev("span[id]:empty, a[id]:empty").attr("id") : undefined);
    markers.push({ index, level, heading: text, rawId, jumpId });
    h.replaceWith(`<p ${markerAttribute}="${index}">${markerPrefix}${index}X</p>`);
  });

  /* ---- links per section (document order; markers delimit sections) ---- */
  const linksBySection = new Map<number, { href: string; text: string }[]>(); // key -1 = intro
  const jumpLinks = new Map<number, JumpLink[]>();
  const external = new Set<string>();
  let currentSection = -1;
  root.find(`p[${markerAttribute}], a[href]`).each((_, el) => {
    const node = $(el);
    const marker = node.attr(markerAttribute);
    if (marker !== undefined) {
      currentSection = Number(marker);
      return;
    }
    const rawHref = (node.attr("href") ?? "").trim();
    if (!rawHref) return;
    if (rawHref.startsWith("#")) {
      const suggested = jumps.get(rawHref);
      if (!suggested || node.is("[onclick], [role], [aria-controls], [download]") || node.closest("pre, code").length) return;
      const label = normalizeWhitespace(node.text());
      if (!label || label.length > 120) return;
      const list = jumpLinks.get(currentSection) ?? [];
      list.push({ current: rawHref, suggested, label });
      jumpLinks.set(currentSection, list);
      return;
    }
    const abs = normalizeUrl(rawHref, baseUrl);
    if (!abs) return;
    if (isSameCrawlSite(abs, siteOrigin)) {
      const href = toSiteHost(abs, siteOrigin);
      const text = normalizeWhitespace(node.text()) || normalizeWhitespace(node.find("img").attr("alt") ?? "");
      const list = linksBySection.get(currentSection) ?? [];
      list.push({ href, text });
      linksBySection.set(currentSection, list);
    } else {
      external.add(abs);
    }
  });

  /* ---- convert + split ---- */
  const md = turndown(root.html() ?? "");
  const pieces = md.split(new RegExp(`${markerPrefix}(\\d+)X`));
  const introMd = tidyMarkdown(pieces[0] ?? "");
  const bodies = new Map<number, string>();
  for (let i = 1; i < pieces.length; i += 2) {
    const idx = Number(pieces[i]);
    bodies.set(idx, tidyMarkdown(pieces[i + 1] ?? ""));
  }

  /* ---- build sections (dropping related-content widgets) ---- */
  const sections: PageSection[] = [];
  const sectionIndices: number[] = [];
  const headingTargets = new Set<string>();
  const usedAnchors = new Set<string>([INTRO_ANCHOR]);
  const nextSuffix = new Map<string, number>();
  const uniqueAnchor = (base: string): string => {
    const stem = base || "section";
    let anchor = stem;
    let n = nextSuffix.get(stem) ?? 2;
    while (usedAnchors.has(anchor)) anchor = `${stem}-${n++}`;
    nextSuffix.set(stem, n);
    usedAnchors.add(anchor);
    return anchor;
  };

  if (introMd) {
    sections.push({ heading: "", anchor: INTRO_ANCHOR, level: 1, order: 0, markdown: introMd });
    sectionIndices.push(-1);
  }
  let skippingRelated = false;
  const contentByHeading = new Map<string, string[]>();
  for (const m of markers) {
    if (m.level === 2) skippingRelated = RELATED_HEADING_RE.test(m.heading);
    if (skippingRelated) continue;
    // Carousel/marquee clones: same heading + body already contained in an earlier same-named section.
    const body = bodies.get(m.index) ?? "";
    if (body.length >= 40) {
      const key = `${m.level}:${m.heading}`;
      const earlier = contentByHeading.get(key) ?? [];
      if (earlier.some(text => text.includes(body) || body.includes(text))) continue;
      earlier.push(body);
      contentByHeading.set(key, earlier);
    }
    const anchor = uniqueAnchor(m.rawId?.trim() || slugify(m.heading));
    sections.push({
      heading: m.heading,
      anchor,
      level: m.level,
      order: sections.length,
      markdown: body,
    });
    sectionIndices.push(m.index);
    if (m.jumpId) headingTargets.add("#" + m.jumpId);
  }

  const internalLinks: InternalLink[] = [];
  const seenLinks = new Set<string>();
  const seenJumps = new Set<string>();
  for (const [i, index] of sectionIndices.entries()) {
    const section = sections[i]!;
    for (const link of jumpLinks.get(index) ?? []) {
      if (seenJumps.size >= 8) break;
      if (!headingTargets.has(link.suggested) || seenJumps.has(link.current)) continue;
      seenJumps.add(link.current);
      (section.jumpLinks ??= []).push(link);
    }
    const anchor = section.anchor;
    for (const l of linksBySection.get(index) ?? []) {
      const key = `${anchor}\u0000${l.href}\u0000${l.text}`;
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      internalLinks.push({ href: l.href, text: l.text, ...(anchor ? { anchor } : {}) });
    }
  }

  const markdown = renderPageMarkdown(h1, sections);
  const finalPath = new URL(contentUrl).pathname;
  const routeType = classifyPath(finalPath);
  const pageType = routeType === "other" && article ? "blog" : routeType;
  const originalLock = lockForPath(path);
  const lock = originalLock.locked ? originalLock : lockForPath(finalPath);
  const lockedSections = detectLockedSections(sections, pageType).map((f) => f.anchor);

  return ParsedPageSchema.parse({
    url: pageUrl,
    path,
    pageType,
    title,
    h1,
    metaDescription,
    canonicalUrl,
    publishedAt,
    modifiedAt,
    markdown,
    sections,
    internalLinks,
    externalLinks: [...external],
    wordCount: countWords(markdown),
    contentHash: sha256Hex(markdown),
    locked: lock.locked,
    lockReason: lock.lockReason,
    lockedSections,
  });
}
