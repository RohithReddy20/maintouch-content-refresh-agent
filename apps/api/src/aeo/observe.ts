import { domainToASCII, domainToUnicode } from "node:url";
import type { AeoProbeObservation } from "@maintouch/shared";

/**
 * Pure parsing of one AEO answer into an observation. No LLM, no I/O: everything here is
 * deterministic so the mention matrix can be recomputed from the stored raw answers at any time.
 */

export interface BrandIdentity {
  name: string;
  /** Bare domain, e.g. "maintouch.com" (scheme / www / path are tolerated and stripped). */
  domain: string;
  aliases?: string[];
}

/**
 * TLDs accepted for *bare* domain references ("see tryprofound.com"). Kept deliberately small so
 * tokens like "Node.js", "Next.js" or "report.pdf" are never mistaken for cited domains.
 */
const BARE_DOMAIN_TLDS = [
  "com",
  "io",
  "ai",
  "co",
  "org",
  "net",
  "app",
  "dev",
  "so",
  "xyz",
  "tech",
  "tools",
  "agency",
  "marketing",
  "us",
  "uk",
  "de",
];

const TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?", "*", "_", "~", "'", '"', "`", ">", "]", "}"]);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "https://www.Maintouch.com/x" | "maintouch.com" → "maintouch.com". */
export function normalizeDomain(domain: string): string {
  let d = domain.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  d = d.split(/[/?#]/)[0] ?? "";
  d = d.replace(/:\d+$/, "").replace(/\.$/, "");
  if (d.startsWith("www.")) d = d.slice(4);
  return domainToASCII(d) || d;
}

/** Hostname of an http(s) URL without "www.", or null when unparsable. */
export function domainOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = normalizeDomain(u.hostname);
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

/** Strip trailing punctuation that is not part of the URL; keep a ")" only when it balances a "(" inside the URL. */
function cleanUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    if (last === undefined) break;
    if (TRAILING_PUNCT.has(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

/**
 * All http(s) URLs in the text, in order of first appearance, de-duplicated.
 * Handles bare URLs, markdown links `[text](url "title")`, autolinks `<url>`, and trailing punctuation.
 */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /https?:\/\/[^\s<>"'`[\]{}|\\^]+/gi;
  for (const m of text.matchAll(re)) {
    const url = cleanUrl(m[0]);
    if (!domainOf(url)) continue;
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

/**
 * Bare domain references without a scheme ("Profound (tryprofound.com)"), restricted to a TLD
 * allow-list. Excludes e-mail addresses and anything that is part of a full URL.
 */
export function extractBareDomains(text: string, siteDomain?: string): string[] {
  const withoutUrls = text.replace(/https?:\/\/[^\s<>"'`[\]{}|\\^]+/gi, " ");
  const tlds = BARE_DOMAIN_TLDS.join("|");
  const label = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?";
  const generic = `(?:${label}\\.)+(?:${tlds})`;
  const site = siteDomain ? normalizeDomain(siteDomain) : "";
  const ownDomains = site ? [...new Set([site, domainToUnicode(site)])].filter(Boolean).map(escapeRegex) : [];
  const own = ownDomains.length ? `|(?:${label}\\.)*(?:${ownDomains.join("|")})` : "";
  const re = new RegExp(`(?<![\\p{L}\\p{N}@.\\-/])(${generic}${own})(?![\\p{L}\\p{N}\\-@]|\\.[\\p{L}\\p{N}])`, "giu");
  const out: string[] = [];
  for (const m of withoutUrls.matchAll(re)) {
    const d = normalizeDomain(m[1] ?? "");
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

interface Span {
  start: number;
  end: number;
}

function findTermSpans(text: string, term: string): Span[] {
  const t = term.trim();
  if (!t) return [];
  // Word-boundary on both sides; inner whitespace of multi-word names is flexible.
  const pattern = escapeRegex(t).replace(/\s+/g, "\\s+");
  const re = new RegExp(`(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])`, "gi");
  return [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const s of sorted) {
    const last = merged.at(-1);
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged;
}

/** Brand terms used for mention detection: name, aliases and the bare domain. */
export function brandTerms(brand: BrandIdentity): string[] {
  const domain = normalizeDomain(brand.domain);
  const terms = [brand.name, ...(brand.aliases ?? []), domain, domainToUnicode(domain)].map((t) => t.trim()).filter((t) => t.length > 0);
  return [...new Set(terms.map((t) => t.toLowerCase()))];
}

/** Character offsets of (merged, non-overlapping) brand mentions. "maintouch.com" counts once, not twice. */
export function brandMentionSpans(answer: string, brand: BrandIdentity): Span[] {
  return mergeSpans(brandTerms(brand).flatMap((term) => findTermSpans(answer, term)));
}

/** Known competitor names found in the answer (word-boundary, case-insensitive), canonical spelling, order of first appearance. */
export function findCompetitors(answer: string, knownCompetitors: string[], brand: BrandIdentity): string[] {
  const brandSet = new Set(brandTerms(brand));
  const found: { name: string; at: number }[] = [];
  const seen = new Set<string>();
  for (const name of knownCompetitors) {
    const key = name.trim().toLowerCase();
    if (!key || seen.has(key) || brandSet.has(key)) continue;
    seen.add(key);
    const spans = findTermSpans(answer, name);
    const first = spans[0];
    if (first) found.push({ name: name.trim(), at: first.start });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.name);
}

export function emptyObservation(): AeoProbeObservation {
  return {
    brandMentioned: false,
    mentionCount: 0,
    firstMentionOffset: null,
    brandCited: false,
    citedUrls: [],
    citedDomains: [],
    competitorsMentioned: [],
  };
}

/**
 * Parse an answer-engine response into an observation.
 *
 * - brandMentioned / mentionCount / firstMentionOffset: word-boundary, case-insensitive matches of the brand
 *   name, aliases, or domain; overlapping matches (name inside "maintouch.com") are merged into one mention.
 * - citedUrls: every http(s) URL (bare, markdown link, autolink), trailing punctuation trimmed.
 * - citedDomains: unique hostnames of citedUrls without "www.", plus bare domain references
 *   ("tryprofound.com") restricted to a TLD allow-list — engines without browsing often cite that way.
 * - brandCited: the brand domain (or a subdomain of it) is among citedDomains.
 * - competitorsMentioned: names from `knownCompetitors` found in the answer (LLM extraction may add more later).
 */
export function observeAnswer(answer: string, brand: BrandIdentity, knownCompetitors: string[] = []): AeoProbeObservation {
  const spans = brandMentionSpans(answer, brand);
  const citedUrls = extractUrls(answer);
  const brandDomain = normalizeDomain(brand.domain);
  const citedDomains: string[] = [];
  for (const d of [...citedUrls.map((u) => domainOf(u)), ...extractBareDomains(answer, brandDomain)]) {
    if (d && !citedDomains.includes(d)) citedDomains.push(d);
  }
  const brandCited =
    brandDomain.length > 0 && citedDomains.some((d) => d === brandDomain || d.endsWith(`.${brandDomain}`));

  return {
    brandMentioned: spans.length > 0,
    mentionCount: spans.length,
    firstMentionOffset: spans[0]?.start ?? null,
    brandCited,
    citedUrls,
    citedDomains,
    competitorsMentioned: findCompetitors(answer, knownCompetitors, brand),
  };
}

/** Case-insensitive union of competitor names, dropping anything that is the brand itself. Keeps first spelling. */
export function mergeCompetitors(brand: BrandIdentity, ...lists: string[][]): string[] {
  const brandSet = new Set(brandTerms(brand));
  const brandCollapsed = [...brandSet].map((t) => t.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "")).filter((t) => t.length >= 4);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list) {
      const name = raw.trim();
      const key = name.toLowerCase();
      const collapsed = key.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");
      if (!name || seen.has(key) || brandSet.has(key)) continue;
      if (brandCollapsed.some((b) => collapsed === b || collapsed.startsWith(b))) continue;
      seen.add(key);
      out.push(name);
    }
  }
  return out;
}
