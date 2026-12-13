import { and, eq, sql } from "drizzle-orm";
import pLimit from "p-limit";
import { z } from "zod";
import { containsVerbatim, normalizeForMatch, normalizeUrl, stripMarkdown, tokenize } from "@maintouch/shared";
import {
  AUTO_LOCKED_PATHS,
  BrandFactSchema,
  BrandProfileSchema,
  type BrandFact,
  type BrandProfile,
  type PageSection,
  type PageType,
} from "@maintouch/shared/schemas";
import type { Db } from "../db/client.js";
import { brandFacts, brandProfiles, pages, workspaces } from "../db/schema.js";
import type { LlmProvider } from "../llm/types.js";
import { detectLockedSections } from "../crawler/classify.js";
import {
  FACT_EXTRACTION_SYSTEM,
  PROFILE_SYNTHESIS_SYSTEM,
  buildFactExtractionPrompt,
  buildProfileSynthesisPrompt,
  type ProfilePromptExcerpt,
} from "./prompts.js";

/* ------------------------------------------------------------------ */
/* Schemas & types                                                     */
/* ------------------------------------------------------------------ */

export const ExtractedFactSchema = BrandFactSchema.omit({ sourceUrl: true });
export type ExtractedFact = z.infer<typeof ExtractedFactSchema>;
export const PageFactsSchema = z.object({ facts: z.array(ExtractedFactSchema) });
export type PageFacts = z.infer<typeof PageFactsSchema>;

/** Max evidence snippet length accepted by the gate (prompt asks for ≤ 300; small slack for table rows). */
export const MAX_EVIDENCE_CHARS = 400;

export interface BrandSourcePage {
  id: string;
  url: string;
  path: string;
  pageType: PageType;
  title: string;
  markdown: string;
}

export interface GatedFact extends BrandFact {
  sourcePageId: string;
}

export type FactRejectionReason = "not_verbatim" | "too_long" | "empty_snippet";

export interface FactGateResult {
  accepted: GatedFact[];
  rejected: { fact: ExtractedFact; reason: FactRejectionReason }[];
}

/* ------------------------------------------------------------------ */
/* Source page selection                                               */
/* ------------------------------------------------------------------ */

const SOURCE_PRIORITY: Partial<Record<PageType, number>> = {
  home: 0,
  about: 1,
  pricing: 2,
  platform: 4,
  solution: 5,
  customer: 6,
  research: 8,
};

/** Priority rank of a page as a brand-context source, or null when it is not a source (blogs, legal, resources, ...). */
export function brandSourceRank(page: Pick<BrandSourcePage, "path" | "pageType">): number | null {
  if (/^\/(?:marketing-agents|features|product|products|services|how-it-works)(\/|$)/.test(page.path)) return 3;
  if (page.pageType === "integration") return page.path === "/integrations" ? 7 : 9;
  return SOURCE_PRIORITY[page.pageType] ?? null;
}

/**
 * Brand-context source pages (spec §2.5): home, about, pricing, /marketing-agents, platform/*, solutions/*,
 * customers/*, the integrations index + crawled integration pages, research. Never blogs or legal pages.
 * Ordered by priority (templated integration detail pages last) and capped at `maxPages`.
 */
export function selectBrandSourcePages<T extends Pick<BrandSourcePage, "path" | "pageType" | "url">>(
  all: T[],
  maxPages = Number.POSITIVE_INFINITY,
): T[] {
  const ranked = all
    .map((p) => ({ p, rank: brandSourceRank(p) }))
    .filter((x): x is { p: T; rank: number } => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.p.url.localeCompare(b.p.url))
    .map((x) => x.p);
  // A site with unconventional routes may have no recognized product/about pages. Use its own
  // non-editorial pages as evidence sources; verbatim fact grounding still applies to every fact.
  const sources = ranked.length ? ranked : all.filter((p) => p.pageType === "other").sort((a, b) => a.url.localeCompare(b.url));
  return sources.slice(0, maxPages);
}

/* ------------------------------------------------------------------ */
/* Deterministic grounding gate                                        */
/* ------------------------------------------------------------------ */

function cleanSnippet(s: string): string {
  let t = s.trim();
  // Models sometimes wrap a quote in quotation marks; the quotes themselves are not page text.
  const wrapped = /^["“'‘](.*)["”'’]$/s.exec(t);
  if (wrapped?.[1]) t = wrapped[1].trim();
  return t;
}

/** True when `snippet` occurs verbatim (whitespace/typography/markdown tolerant) in the page Markdown or its plain text. */
export function snippetIsVerbatim(pageMarkdown: string, snippet: string): boolean {
  return containsVerbatim(pageMarkdown, snippet) || containsVerbatim(stripMarkdown(pageMarkdown), snippet);
}

/**
 * Keep only facts whose evidence snippet is found verbatim in the page they were extracted from.
 * Accepted facts get sourceUrl = the crawled page URL (exact) and sourcePageId.
 */
export function gateFacts(page: Pick<BrandSourcePage, "id" | "url" | "markdown">, facts: ExtractedFact[]): FactGateResult {
  const accepted: GatedFact[] = [];
  const rejected: FactGateResult["rejected"] = [];
  for (const fact of facts) {
    const raw = fact.evidenceSnippet ?? "";
    const candidates = [...new Set([raw.trim(), cleanSnippet(raw)])].filter((c) => c.length > 0);
    if (candidates.length === 0) {
      rejected.push({ fact, reason: "empty_snippet" });
      continue;
    }
    const verbatim = candidates.find((c) => snippetIsVerbatim(page.markdown, c));
    if (!verbatim) {
      rejected.push({ fact, reason: "not_verbatim" });
      continue;
    }
    if (verbatim.length > MAX_EVIDENCE_CHARS) {
      rejected.push({ fact, reason: "too_long" });
      continue;
    }
    accepted.push({
      category: fact.category,
      statement: fact.statement.trim(),
      evidenceSnippet: verbatim,
      confidence: Math.min(1, Math.max(0, fact.confidence)),
      sourceUrl: page.url,
      sourcePageId: page.id,
    });
  }
  return { accepted, rejected };
}

export interface PageFactsOutcome extends FactGateResult {
  proposed: number;
  model: string;
}

/** One structured fact-extraction call for a page, followed by the deterministic verbatim gate. */
export async function extractPageFacts(
  llm: LlmProvider,
  ctx: { brandName: string; domain: string; workspaceId: string },
  page: Pick<BrandSourcePage, "id" | "url" | "pageType" | "title" | "markdown">,
): Promise<PageFactsOutcome> {
  const res = await llm.generateStructured({
    tier: "standard",
    schemaName: "PageFacts",
    schema: PageFactsSchema,
    system: FACT_EXTRACTION_SYSTEM,
    prompt: buildFactExtractionPrompt(ctx.brandName, ctx.domain, page),
    meta: { purpose: "brand_fact_extract", workspaceId: ctx.workspaceId },
  });
  return { ...gateFacts(page, res.data.facts), proposed: res.data.facts.length, model: res.model };
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Drop near-identical statements (normalized-equal, or token Jaccard ≥ threshold), keeping the higher-confidence
 * fact (earlier one on ties). Facts quoting different numbers are never merged.
 */
export function dedupeFacts<T extends Pick<BrandFact, "statement" | "confidence">>(facts: T[], threshold = 0.85): T[] {
  const kept: { fact: T; norm: string; tokens: Set<string>; numbers: string }[] = [];
  for (const fact of facts) {
    const norm = normalizeForMatch(fact.statement);
    const tokens = new Set(tokenize(fact.statement));
    const numbers = (norm.match(/\d[\d,.]*%?/g) ?? []).sort().join(" ");
    const dup = kept.find(
      (k) => k.norm === norm || (k.numbers === numbers && jaccard(k.tokens, tokens) >= threshold),
    );
    if (!dup) kept.push({ fact, norm, tokens, numbers });
    else if (fact.confidence > dup.fact.confidence) Object.assign(dup, { fact, norm, tokens, numbers });
  }
  return kept.map((k) => k.fact);
}

/* ------------------------------------------------------------------ */
/* Profile sanitization                                                */
/* ------------------------------------------------------------------ */

/**
 * Generic guardrails added to every profile. They are regex patterns (the invariant checker treats
 * "/…/flags" entries as regexes) and are labelled with a `generic_guardrail` named group so they are
 * clearly distinguishable from site-derived banned claims.
 */
export const GENERIC_BANNED_CLAIMS: readonly string[] = [
  String.raw`/(?<generic_guardrail>guarantee[ds]?\s+(a\s+|the\s+)?(#\s?1|number one|first[- ]page|page[- ]one|top[- ]\d+)\s*(ranking|rankings|position|spot|placement|result)?)/i`,
  String.raw`/(?<generic_guardrail>guarantee[ds]?\s+(to\s+)?(rank|rankings|traffic|citations?|leads|pipeline|results|be cited|appear in))/i`,
  String.raw`/(?<generic_guardrail>(100%|fully|completely)\s+(guaranteed|risk[- ]free|accurate results))/i`,
  String.raw`/(?<generic_guardrail>(official|certified|preferred)\s+(google|openai|anthropic|perplexity|microsoft|bing)\s+partner|partner(ed|ship)?\s+with\s+(google|openai|anthropic|perplexity))/i`,
  String.raw`/(?<generic_guardrail>(endorsed|certified|approved|recommended)\s+by\s+(google|openai|chatgpt|anthropic|perplexity|microsoft))/i`,
  String.raw`/(?<generic_guardrail>(instant|overnight|immediate)\s+(#\s?1\s+)?(rankings?|results|traffic))/i`,
  String.raw`/(?<generic_guardrail>(never|won't|will not)\s+(get|be)\s+penali[sz]ed|penalty[- ]proof|algorithm[- ]proof)/i`,
  String.raw`/(?<generic_guardrail>(all|every|our)\s+(customers?|clients?)\s+(see|saw|get|achieve[sd]?|report(ed)?)\s+(an?\s+)?(average\s+(of\s+)?)?\+?\d[\d,.]*\s*(%|x\b))/i`,
];

export interface SanitizeContext {
  /** Crawled page Markdown keyed by normalized URL. */
  pageTextByUrl: Map<string, string>;
  /** Paths of crawled pages that are page-level locked. */
  lockedPagePaths: string[];
  /** Locked sections detected at crawl time. */
  lockedSections: { path: string; anchor: string; reason: string }[];
  /** Known (path → anchors) for validating model-proposed locked sections. */
  knownAnchors: Map<string, Set<string>>;
  brandName: string;
  domain: string;
}

function normKey(url: string): string {
  return normalizeUrl(url, url) ?? url.trim();
}

/**
 * Deterministic post-processing of the synthesized profile:
 * - drop voice excerpts that are not verbatim in their sourceUrl's crawled page (or whose URL was not crawled);
 * - lockedPages ⊇ AUTO_LOCKED_PATHS ∪ crawled locked pages; lockedSections ⊇ crawl-detected ones;
 * - bannedClaims ⊇ GENERIC_BANNED_CLAIMS; empty/duplicate list entries removed.
 */
export function sanitizeProfile(
  profile: BrandProfile,
  ctx: SanitizeContext,
): { profile: BrandProfile; droppedExcerpts: BrandProfile["voice"]["excerpts"] } {
  const dropped: BrandProfile["voice"]["excerpts"] = [];
  const excerpts: BrandProfile["voice"]["excerpts"] = [];
  for (const ex of profile.voice.excerpts) {
    const key = normKey(ex.sourceUrl);
    const text = ctx.pageTextByUrl.get(key);
    const quote = cleanSnippet(ex.excerpt);
    if (text !== undefined && quote && snippetIsVerbatim(text, quote)) excerpts.push({ ...ex, excerpt: quote, sourceUrl: key });
    else dropped.push(ex);
  }

  const uniq = (xs: string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const x of xs.map((s) => s.trim()).filter(Boolean)) {
      const k = x.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(x);
      }
    }
    return out;
  };

  const lockedPages = uniq([
    ...AUTO_LOCKED_PATHS,
    ...ctx.lockedPagePaths,
    ...profile.lockedPages.filter((p) => p.startsWith("/")),
  ]);
  const sectionKey = (s: { path: string; anchor: string }) => `${s.path}#${s.anchor}`;
  const lockedSectionMap = new Map<string, { path: string; anchor: string; reason: string }>();
  for (const s of ctx.lockedSections) lockedSectionMap.set(sectionKey(s), s);
  for (const s of profile.lockedSections) {
    if (ctx.knownAnchors.get(s.path)?.has(s.anchor) && !lockedSectionMap.has(sectionKey(s))) lockedSectionMap.set(sectionKey(s), s);
  }

  const clean: BrandProfile = {
    ...profile,
    // A workspace label can be "Production" or a hostname. Accept a model-extracted brand name
    // only when the site's own text contains it; the source domain is never model-controlled.
    brandName: profile.brandName.trim() && [...ctx.pageTextByUrl.values()].some((text) => snippetIsVerbatim(text, profile.brandName.trim()))
      ? profile.brandName.trim() : ctx.brandName,
    domain: ctx.domain,
    voice: {
      toneDescriptors: uniq(profile.voice.toneDescriptors),
      guidelines: uniq(profile.voice.guidelines),
      excerpts,
    },
    icp: {
      summary: profile.icp.summary.trim(),
      roles: uniq(profile.icp.roles),
      companyTypes: uniq(profile.icp.companyTypes),
      painPoints: uniq(profile.icp.painPoints),
    },
    allowedClaims: uniq(profile.allowedClaims),
    bannedClaims: uniq([...profile.bannedClaims, ...GENERIC_BANNED_CLAIMS]),
    competitorFraming: uniq(profile.competitorFraming),
    competitors: uniq(profile.competitors),
    lockedPages,
    lockedSections: [...lockedSectionMap.values()],
  };
  return { profile: BrandProfileSchema.parse(clean), droppedExcerpts: dropped };
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                       */
/* ------------------------------------------------------------------ */

export interface ExtractBrandOptions {
  /** Explicit selection made in the import preview. Never fall back to unselected pages. */
  sourceIds?: string[];
  /** Cap on source pages sent to the LLM (default 50; integration detail pages are dropped first). */
  maxPages?: number;
  /** Concurrent per-page fact extraction calls (default 4). */
  concurrency?: number;
  log?: (msg: string) => void;
}

export interface ExtractBrandResult {
  profileId: string;
  facts: number;
  rejectedNonVerbatim: number;
  sourcePages: number;
}

const LOCK_KIND_REASON: Record<string, string> = {
  pricing_table: "pricing table (auto-detected at crawl)",
  legal_disclaimer: "legal disclaimer (auto-detected at crawl)",
  primary_cta: "primary CTA block (auto-detected at crawl)",
};

/** Voice excerpt for synthesis: the page's opening Markdown (H1 + intro + first section), trimmed at a paragraph. */
export function voiceExcerpt(markdown: string, maxChars = 1200): string {
  if (markdown.length <= maxChars) return markdown;
  const cut = markdown.slice(0, maxChars);
  const lastBreak = cut.lastIndexOf("\n\n");
  return (lastBreak > maxChars * 0.5 ? cut.slice(0, lastBreak) : cut).trim();
}

/**
 * Build the Brand Fact Store + Brand Profile for a workspace from its crawled pages (spec §2.5):
 * per-page structured fact extraction → deterministic verbatim gate → de-duplication → profile synthesis →
 * deterministic profile sanitization → persist (new active profile version + facts).
 */
export async function extractBrandContext(
  db: Db,
  llm: LlmProvider,
  workspaceId: string,
  opts: ExtractBrandOptions = {},
): Promise<ExtractBrandResult> {
  const log = opts.log ?? (() => {});
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!ws) throw new Error(`extractBrandContext: workspace ${workspaceId} not found`);
  const domain = new URL(ws.siteUrl).hostname.replace(/^www\./, "");
  const brandName = ws.name;

  const allPages = await db
    .select({
      id: pages.id,
      lastCrawledAt: pages.lastCrawledAt,
      latestFetchFailure: pages.latestFetchFailure,
      httpStatus: pages.httpStatus,
      url: pages.url,
      path: pages.path,
      pageType: pages.pageType,
      title: pages.title,
      markdown: pages.markdown,
      sections: pages.sections,
      locked: pages.locked,
      lockedSections: pages.lockedSections,
    })
    .from(pages)
    .where(eq(pages.workspaceId, workspaceId));
  const since = Date.parse(ws.crawlCoverage?.startedAt ?? "") || 0;
  const sources = opts.sourceIds ? opts.sourceIds.slice(0, opts.maxPages ?? 50).map(id => {
    const p = allPages.find(row => row.id === id);
    if (!p || p.latestFetchFailure || p.httpStatus >= 400 || !p.markdown.trim() || p.lastCrawledAt.getTime() < since) {
      throw new Error("A selected source is no longer available. Review the imported pages again.");
    }
    return p;
  }) : selectBrandSourcePages(allPages.filter(p => !p.latestFetchFailure && p.httpStatus < 400), opts.maxPages ?? 50);
  if (sources.length === 0) throw new Error("extractBrandContext: no crawled brand source pages — run the crawl first");
  log(`fact extraction over ${sources.length} source pages (of ${allPages.length} crawled)`);

  /* ---- per-page fact extraction ---- */
  const limit = pLimit(opts.concurrency ?? 4);
  const models = new Set<string>();
  let rejectedNonVerbatim = 0;
  let rejectedOther = 0;
  let succeeded = 0;
  const failures: string[] = [];
  const accepted: GatedFact[] = [];
  await Promise.all(
    sources.map((page) =>
      limit(async () => {
        try {
          const gate = await extractPageFacts(llm, { brandName, domain, workspaceId }, page);
          models.add(gate.model);
          const nonVerbatim = gate.rejected.filter((r) => r.reason === "not_verbatim").length;
          rejectedNonVerbatim += nonVerbatim;
          rejectedOther += gate.rejected.length - nonVerbatim;
          accepted.push(...gate.accepted);
          succeeded += 1;
          log(
            `facts ${page.path}: ${gate.proposed} proposed, ${gate.accepted.length} verbatim-grounded, ${gate.rejected.length} rejected`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${page.path}: ${message.slice(0, 300)}`);
          log(`facts ${page.path}: FAILED ${message}`);
        }
      }),
    ),
  );
  if (succeeded < Math.ceil(sources.length * 0.5)) {
    throw new Error(`Brand extraction completed only ${succeeded}/${sources.length} source pages (< 50%). ${failures.slice(0, 2).join("; ")}`);
  }

  // Stable order (source priority, then extraction order within a page) before de-duplication.
  const order = new Map(sources.map((p, i) => [p.id, i]));
  accepted.sort((a, b) => (order.get(a.sourcePageId) ?? 0) - (order.get(b.sourcePageId) ?? 0));
  const facts = dedupeFacts(accepted);
  log(
    `facts: ${accepted.length} grounded → ${facts.length} after de-dup; rejected ${rejectedNonVerbatim} non-verbatim, ${rejectedOther} other`,
  );

  /* ---- profile synthesis ---- */
  const excerpts: ProfilePromptExcerpt[] = sources.slice(0, 24).map((p) => ({
    url: p.url,
    pageType: p.pageType,
    text: voiceExcerpt(p.markdown),
  }));
  const promptFacts = [...facts]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 250)
    .map((f) => ({ category: f.category, statement: f.statement, evidenceSnippet: f.evidenceSnippet, sourceUrl: f.sourceUrl }));
  const synth = await llm.generateStructured({
    tier: "standard",
    schemaName: "BrandProfile",
    schema: BrandProfileSchema,
    system: PROFILE_SYNTHESIS_SYSTEM,
    prompt: buildProfileSynthesisPrompt({ brandName, domain, facts: promptFacts, excerpts }),
    meta: { purpose: "brand_profile_synthesis", workspaceId },
  });
  models.add(synth.model);

  const pageTextByUrl = new Map(allPages.map((p) => [normKey(p.url), p.markdown]));
  const knownAnchors = new Map(allPages.map((p) => [p.path, new Set((p.sections as PageSection[]).map((s) => s.anchor))]));
  const lockedSections = allPages.flatMap((p) => {
    if (p.lockedSections.length === 0) return [];
    const kinds = new Map(detectLockedSections(p.sections, p.pageType).map((f) => [f.anchor, f.kind]));
    return p.lockedSections.map((anchor) => ({
      path: p.path,
      anchor,
      reason: LOCK_KIND_REASON[kinds.get(anchor) ?? ""] ?? "locked section (auto-detected at crawl)",
    }));
  });
  const { profile, droppedExcerpts } = sanitizeProfile(synth.data, {
    pageTextByUrl,
    lockedPagePaths: allPages.filter((p) => p.locked).map((p) => p.path),
    lockedSections,
    knownAnchors,
    brandName,
    domain,
  });
  log(
    `profile: ${profile.voice.excerpts.length} verbatim voice excerpts kept (${droppedExcerpts.length} dropped), ${profile.bannedClaims.length} banned claims, ${profile.lockedPages.length} locked pages, ${profile.lockedSections.length} locked sections`,
  );

  /* ---- persist ---- */
  const extractionModel = [...models].join(",");
  const profileId = await db.transaction(async (tx) => {
    // Rule acceptance also locks this row before versioning. Serialize publication of new
    // profiles so concurrent extraction cannot allocate the same version or leave two active.
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    const [{ maxVersion } = { maxVersion: 0 }] = await tx
      .select({ maxVersion: sql<number>`coalesce(max(${brandProfiles.version}), 0)::int` })
      .from(brandProfiles)
      .where(eq(brandProfiles.workspaceId, workspaceId));
    await tx
      .update(brandProfiles)
      .set({ active: false })
      .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)));
    const [row] = await tx
      .insert(brandProfiles)
      .values({
        workspaceId,
        version: maxVersion + 1,
        active: true,
        profile,
        sourcePageUrls: sources.map((p) => p.url),
        extractionModel,
      })
      .returning({ id: brandProfiles.id });
    if (!row) throw new Error("extractBrandContext: brand_profiles insert returned no row");
    if (facts.length > 0) {
      await tx.insert(brandFacts).values(
        facts.map((f) => ({
          workspaceId,
          brandProfileId: row.id,
          sourcePageId: f.sourcePageId,
          category: f.category,
          statement: f.statement,
          sourceUrl: f.sourceUrl,
          evidenceSnippet: f.evidenceSnippet,
          confidence: f.confidence,
          verifiedVerbatim: true,
        })),
      );
    }
    return row.id;
  });
  log(`persisted brand profile ${profileId} (${facts.length} facts, model ${extractionModel})`);

  return { profileId, facts: facts.length, rejectedNonVerbatim, sourcePages: sources.length };
}
