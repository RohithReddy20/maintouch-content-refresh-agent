import { AUTO_LOCKED_PATHS, type PageSection, type PageType } from "@maintouch/shared/schemas";

/**
 * Path → PageType. Paths are expected without a trailing slash (except "/").
 * Index/listing pages for blogs and resources ("/blogs", "/resources") are "other" so they are never
 * picked as refresh candidates; "/integrations" (index) counts as an integration page.
 */
export function classifyPath(path: string): PageType {
  const p = normalizePath(path);
  if (p === "/") return "home";
  if (p === "/pricing") return "pricing";
  if (p === "/privacy-policy" || p === "/terms-of-service") return "legal";
  if (p === "/contact") return "contact";
  if (p === "/demo") return "demo";
  if (p === "/about") return "about";
  if (p === "/platform" || p.startsWith("/platform/")) return "platform";
  if (p === "/solutions" || p.startsWith("/solutions/")) return "solution";
  if (p === "/customers" || p.startsWith("/customers/")) return "customer";
  if (p.startsWith("/integrations")) return "integration";
  if (p.startsWith("/blogs/")) return "blog";
  if (p.startsWith("/resources/")) return "resource";
  if (p === "/research" || p.startsWith("/research/")) return "research";
  return "other";
}

const AUTO_LOCK_REASONS: Record<(typeof AUTO_LOCKED_PATHS)[number], string> = {
  "/": "auto-locked: homepage (high-risk core page)",
  "/pricing": "auto-locked: pricing page (pricing tables & plan claims)",
  "/privacy-policy": "auto-locked: legal page (privacy policy)",
  "/terms-of-service": "auto-locked: legal page (terms of service)",
  "/contact": "auto-locked: contact page (primary conversion form)",
  "/demo": "auto-locked: demo page (primary conversion form)",
};

/** Promo/legal terms pages outside the fixed list (e.g. /resources/othership-demo-promo-terms). Never applied to blog posts. */
const LEGAL_SLUG_RE =
  /(^|-)(terms-of-(service|use)|terms-and-conditions|privacy-(policy|notice)|legal-notice|disclaimer|cookie-policy|dpa|gdpr)(-|$)|(^|-)(terms|legal)$/i;

export interface PageLock {
  locked: boolean;
  lockReason: string | null;
}

/** Page-level auto-lock (spec §2.3): AUTO_LOCKED_PATHS plus any terms/legal-looking slug. */
export function lockForPath(path: string): PageLock {
  const p = normalizePath(path);
  const fixed = (AUTO_LOCKED_PATHS as readonly string[]).includes(p);
  if (fixed) return { locked: true, lockReason: AUTO_LOCK_REASONS[p as (typeof AUTO_LOCKED_PATHS)[number]] };
  const slug = p.split("/").filter(Boolean).pop() ?? "";
  if (classifyPath(p) !== "blog" && LEGAL_SLUG_RE.test(slug)) return { locked: true, lockReason: "auto-locked: legal/terms content" };
  return { locked: false, lockReason: null };
}

/* ------------------------------------------------------------------ */
/* Locked section detection                                            */
/* ------------------------------------------------------------------ */

const CTA_PHRASE_RE =
  /\b(book (a |your )?(free )?(demo|call|consultation|strategy call)|get (a )?(free )?demo|request (a )?demo|schedule (a )?(demo|call)|get started|start (now|your (free )?trial|(a )?free trial)|start for free|try (it |maintouch )?(now|(for )?free)|talk to (sales|us|an expert)|contact (sales|us)|sign up( free| for free)?|see (it|maintouch) in action|get (a )?plan|get bulk pricing)\b/i;
/** Headings that announce a conversion block ("Ready to win AI search?", "Start your free trial"). */
const CTA_HEADING_RE =
  /^(ready to|want to (see|try|grow|win)|see (it|maintouch|how) in action|try maintouch|get started|start (now|today|growing|winning)|what to do next|next steps?)\b/i;
const CTA_TARGET_RE = /\/(demo|contact|pricing|signup|sign-up|register|get-started|trial)(\/|$|\?|#)/i;
const MD_LINK_RE = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const PRICE_RE = /(?:[$€£]\s?\d[\d,.]*\s*(?:\/\s*(?:mo|month|yr|year|user|seat)|per (?:month|year|user|seat))|\b(?:per|\/)\s?month\b)/i;
const PRICING_HEADING_RE = /\b(pricing|plans?|compare plans|billing)\b/i;
const LEGAL_HEADING_RE =
  /\b(disclaimers?|legal (notice|disclaimer|information|terms)|terms (of (service|use)|and conditions)|privacy (policy|notice)|warrant(y|ies)|limitation of liability|indemnif\w+|governing law)\b/i;
const LEGAL_BODY_RE =
  /^(\*\*|_)?(disclaimer|legal notice|important notice)\b|for informational purposes only|does not constitute (legal|financial|medical) advice|not (legal|financial|medical) advice/i;

function plainText(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(MD_LINK_RE, "$1")
    .replace(/[*_`>#|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function linkTargets(md: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(MD_LINK_RE)) if (m[2]) out.push(m[2]);
  return out;
}

export type SectionLockKind = "pricing_table" | "legal_disclaimer" | "primary_cta";

export interface SectionLockFinding {
  anchor: string;
  kind: SectionLockKind;
}

/**
 * Short block with CTA phrasing. `strict` (editorial pages) additionally requires a link to a conversion
 * route (/demo, /contact, /pricing, signup); marketing pages often render the CTA as a bare button label.
 */
export function isCtaBlock(section: Pick<PageSection, "heading" | "markdown">, strict = true): boolean {
  const text = plainText(section.markdown);
  const words = text ? text.split(" ").length : 0;
  const hasConversionLink = linkTargets(section.markdown).some((t) => CTA_TARGET_RE.test(t));
  if (strict && !hasConversionLink) return false;
  if (words > (hasConversionLink ? 70 : 50)) return false;
  const linkTexts = [...section.markdown.matchAll(MD_LINK_RE)].map((m) => m[1] ?? "").join(" ");
  if (!strict) return CTA_PHRASE_RE.test(`${section.heading} ${text} ${linkTexts}`);
  // Editorial pages: the block must *be* a CTA — a CTA-style heading, or almost nothing besides the CTA link
  // (a short FAQ answer that mentions "book a demo" inline stays refreshable).
  if (CTA_PHRASE_RE.test(section.heading) || CTA_HEADING_RE.test(section.heading)) return true;
  const nonLinkText = plainText(section.markdown.replace(MD_LINK_RE, " "));
  const nonLinkWords = nonLinkText ? nonLinkText.split(" ").length : 0;
  return nonLinkWords <= 8 && CTA_PHRASE_RE.test(linkTexts);
}

function isPricingTable(section: Pick<PageSection, "heading" | "markdown">): boolean {
  const md = section.markdown;
  const hasTable = /^\s*\|.*\|\s*$/m.test(md);
  const priceHits = (md.match(new RegExp(PRICE_RE.source, "gi")) ?? []).length;
  if (priceHits === 0) return false;
  if (PRICING_HEADING_RE.test(section.heading) || hasTable) return true;
  // A plan card: a per-period price next to a signup/demo call to action.
  return linkTargets(md).some((t) => CTA_TARGET_RE.test(t));
}

function isLegalDisclaimer(section: Pick<PageSection, "heading" | "markdown">): boolean {
  if (LEGAL_HEADING_RE.test(section.heading)) return true;
  return LEGAL_BODY_RE.test(plainText(section.markdown).slice(0, 400));
}

/**
 * Detect sections that must never be touched by refresh hunks (spec §2.3): pricing tables, legal
 * disclaimers and primary CTA blocks.
 *
 * Blog/resource/research articles are treated conservatively: only an unmistakable CTA block (≤ 70 words,
 * links to a conversion route, and either a CTA-style heading such as "Ready to…"/"Next steps" or almost no
 * text besides the CTA link) or an explicit disclaimer is locked. An article's "Pricing" comparison section
 * or an FAQ answer that mentions "book a demo" inline is normal editorial content and stays refreshable.
 */
export function detectLockedSections(
  sections: Pick<PageSection, "anchor" | "heading" | "markdown" | "level">[],
  pageType: PageType,
): SectionLockFinding[] {
  const editorial = pageType === "blog" || pageType === "resource" || pageType === "research";
  const findings: SectionLockFinding[] = [];
  for (const s of sections) {
    let kind: SectionLockKind | null = null;
    if (editorial) {
      if (isCtaBlock(s)) kind = "primary_cta";
      else if (/\bdisclaimer\b/i.test(s.heading) || LEGAL_BODY_RE.test(plainText(s.markdown).slice(0, 200))) {
        kind = "legal_disclaimer";
      }
    } else {
      if (isPricingTable(s)) kind = "pricing_table";
      else if (isLegalDisclaimer(s)) kind = "legal_disclaimer";
      else if (isCtaBlock(s, false)) kind = "primary_cta";
    }
    if (kind) findings.push({ anchor: s.anchor, kind });
  }
  return findings;
}

export function normalizePath(path: string): string {
  let p = path.split(/[?#]/)[0] ?? "/";
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}
