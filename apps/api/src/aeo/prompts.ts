import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { AeoPromptSchema, type AeoPrompt, type BrandProfile } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { aeoPrompts, brandProfiles, pages, workspaces } from "../db/schema.js";
import type { LlmProvider } from "../llm/types.js";
import { brandTerms, normalizeDomain, type BrandIdentity } from "./observe.js";

export interface BrandContext {
  identity: BrandIdentity;
  profile: BrandProfile | null;
  competitors: string[];
}

/**
 * Brand identity for AEO work: the active Brand Profile when present, else derived from the workspace
 * (name + site host). The bare host label ("maintouch") is always an alias so the leak check and mention
 * detection catch "Maintouch", "MainTouch" and "maintouch.com" alike.
 */
export async function loadBrandContext(db: Db, workspaceId: string): Promise<BrandContext> {
  const [ws] = await db
    .select({ name: workspaces.name, siteUrl: workspaces.siteUrl })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!ws) throw new Error(`workspace ${workspaceId} not found`);
  const [row] = await db
    .select({ profile: brandProfiles.profile })
    .from(brandProfiles)
    .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true)))
    .orderBy(desc(brandProfiles.version))
    .limit(1);
  const profile = row?.profile ?? null;
  const host = normalizeDomain(ws.siteUrl);
  const hostLabel = host.split(".")[0] ?? host;
  const name = profile?.brandName?.trim() || ws.name.trim() || hostLabel;
  const domain = profile?.domain ? normalizeDomain(profile.domain) : host;
  const aliases = [...new Set([hostLabel, ws.name.trim()].filter((a) => a && a.toLowerCase() !== name.toLowerCase()))];
  return { identity: { name, domain, aliases }, profile, competitors: profile?.competitors ?? [] };
}

/**
 * Indices of texts that leak the brand: word-boundary match of any brand term, or the brand name with
 * spacing/punctuation removed ("Main-Touch", "MainTouch.com").
 */
export function findBrandLeaks(texts: string[], brand: BrandIdentity): number[] {
  const terms = brandTerms(brand);
  const collapsedTerms = terms.map((t) => t.replace(/[^a-z0-9]/g, "")).filter((t) => t.length >= 5);
  return texts.flatMap((text, i) => {
    const lower = text.toLowerCase();
    const collapsed = lower.replace(/[^a-z0-9]/g, "");
    const hit =
      terms.some((t) => new RegExp(`(?<![a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(lower)) ||
      collapsedTerms.some((t) => collapsed.includes(t));
    return hit ? [i] : [];
  });
}

function normalizedKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Why a generated prompt set is unusable (empty array = acceptable). */
export function validatePromptSet(prompts: AeoPrompt[], brand: BrandIdentity): string[] {
  const problems: string[] = [];
  for (const i of findBrandLeaks(prompts.map((p) => `${p.text} ${p.topic}`), brand)) {
    problems.push(`prompt ${i + 1} mentions the brand ("${prompts[i]?.text}")`);
  }
  const seen = new Map<string, number>();
  prompts.forEach((p, i) => {
    const k = normalizedKey(p.text);
    const prev = seen.get(k);
    if (prev !== undefined) problems.push(`prompt ${i + 1} duplicates prompt ${prev + 1}`);
    else seen.set(k, i);
  });
  return problems;
}

const SYSTEM = `You design unbiased AEO (answer engine optimization) visibility benchmarks.
You write the exact questions real buyers type into AI assistants (ChatGPT, Claude, Perplexity, Gemini).
The benchmark measures whether a company is recommended *organically*, so the questions must never name or hint at that company.`;

function buildPrompt(count: number, brand: BrandIdentity, feedback: string[]): string {
  const lines = [
    `Write exactly ${count} distinct questions that a growth or marketing lead at a B2B SaaS company would ask an AI assistant while researching how to solve a problem or which vendors to shortlist.`,
    "",
    "Requirements:",
    "- Topic area: the content in the CONTEXT (AEO / GEO / SEO content operations, getting cited in AI answers, AI search / brand visibility tracking, content refresh and automation, SEO tooling). Each question must be one that the site's blog content listed in CONTEXT could plausibly answer.",
    "- High intent: vendor shortlists (\"which tools…\"), comparisons, how-to questions about running AEO/GEO/SEO content ops, problem/solution questions, category discovery.",
    "- Use every intent at least once: vendor_shortlist, comparison, how_to, problem_solution, category_discovery.",
    `- NEVER mention "${brand.name}", "${normalizeDomain(brand.domain)}" or any of its product names, and do not paraphrase its tagline. The questions must be unbiased.`,
    "- At most 2 questions may name a well-known third-party vendor (e.g. a comparison); the rest must be vendor-neutral.",
    "- Natural phrasing as typed into a chat box, 12–35 words, ending with \"?\". Mention the asker's context (B2B SaaS, small team, etc.) where natural.",
    "- `topic`: a 2–5 word lowercase label. `intent`: one of category_discovery | comparison | how_to | problem_solution | vendor_shortlist.",
  ];
  if (feedback.length > 0) {
    lines.push("", "Your previous set was rejected:", ...feedback.map((f) => `- ${f}`), `Write a completely new set of ${count} questions that fixes this.`);
  }
  lines.push("", 'Return JSON: { "prompts": [{ "text", "intent", "topic" }] }');
  return lines.join("\n");
}

function buildContext(ctx: BrandContext, blogTopics: string[]): string {
  const p = ctx.profile;
  const parts = [
    "CONTEXT (for choosing topics only — never name this company in the questions)",
    `Company: ${ctx.identity.name} (${ctx.identity.domain})`,
  ];
  if (p) {
    parts.push(`Positioning: ${p.positioning}`);
    parts.push(`ICP: ${p.icp.summary}`);
    if (p.icp.roles.length) parts.push(`Buyer roles: ${p.icp.roles.join(", ")}`);
    if (p.icp.companyTypes.length) parts.push(`Company types: ${p.icp.companyTypes.join(", ")}`);
    if (p.icp.painPoints.length) parts.push(`Pain points: ${p.icp.painPoints.join("; ")}`);
    if (p.competitors.length) parts.push(`Competitive set (may appear in at most 2 comparison questions): ${p.competitors.join(", ")}`);
  }
  parts.push("", `Blog articles on the site (${blogTopics.length}):`, ...blogTopics.map((t) => `- ${t}`));
  return parts.join("\n");
}

export interface GeneratedAeoPromptRow {
  id: string;
  text: string;
  intent: string;
  topic: string;
}

/**
 * Generate `count` unbiased high-intent buyer prompts from the brand profile + crawled blog titles, reject
 * (and regenerate) any set that leaks the brand name/domain or repeats a question, then persist them as the
 * workspace's active prompt set (previous active prompts are deactivated, not deleted — old probe runs keep
 * pointing at them).
 */
export async function generateAeoPrompts(
  db: Db,
  llm: LlmProvider,
  workspaceId: string,
  opts: { count?: number; maxAttempts?: number; log?: (msg: string) => void } = {},
): Promise<GeneratedAeoPromptRow[]> {
  const count = opts.count ?? 8;
  const maxAttempts = opts.maxAttempts ?? 3;
  const ctx = await loadBrandContext(db, workspaceId);

  const blogRows = await db
    .select({ title: pages.title, h1: pages.h1 })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.pageType, "blog")))
    .orderBy(asc(pages.url));
  const blogTopics: string[] = [];
  for (const r of blogRows) {
    const label = r.h1.trim() && r.h1.trim() !== r.title.trim() ? `${r.h1.trim()} (title: ${r.title.trim()})` : r.title.trim() || r.h1.trim();
    if (label && !blogTopics.includes(label)) blogTopics.push(label);
    if (blogTopics.length >= 120) break;
  }
  if (blogTopics.length === 0) throw new Error("generateAeoPrompts: no crawled blog pages — crawl the site first");

  const schema = z.object({ prompts: z.array(AeoPromptSchema).length(count) });
  const cachedContext = buildContext(ctx, blogTopics);
  let feedback: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await llm.generateStructured({
      system: SYSTEM,
      cachedContext,
      prompt: buildPrompt(count, ctx.identity, feedback),
      schema,
      schemaName: "AeoPrompts",
      tier: "standard",
      meta: { purpose: "aeo_prompt_generation", workspaceId },
    });
    const prompts = res.data.prompts.map((p) => ({ ...p, text: p.text.trim(), topic: p.topic.trim().toLowerCase() }));
    const problems = validatePromptSet(prompts, ctx.identity);
    if (problems.length > 0) {
      opts.log?.(`[aeo] prompt set attempt ${attempt} rejected: ${problems.join("; ")}`);
      feedback = problems;
      continue;
    }

    return db.transaction(async (tx) => {
      await tx
        .update(aeoPrompts)
        .set({ active: false })
        .where(and(eq(aeoPrompts.workspaceId, workspaceId), eq(aeoPrompts.active, true)));
      // Explicit, strictly increasing createdAt keeps the generated order (now() is constant inside a transaction).
      const base = Date.now();
      const inserted = await tx
        .insert(aeoPrompts)
        .values(
          prompts.map((p, i) => ({
            workspaceId,
            text: p.text,
            intent: p.intent,
            topic: p.topic,
            active: true,
            generatedBy: res.engine,
            createdAt: new Date(base + i),
          })),
        )
        .returning({ id: aeoPrompts.id, text: aeoPrompts.text, intent: aeoPrompts.intent, topic: aeoPrompts.topic });
      return inserted;
    });
  }
  throw new Error(`generateAeoPrompts: no acceptable prompt set after ${maxAttempts} attempts (${feedback.join("; ")})`);
}

/** Active prompts for a workspace, oldest first (stable order for probing and reports). */
export async function loadActivePrompts(db: Db, workspaceId: string): Promise<GeneratedAeoPromptRow[]> {
  return db
    .select({ id: aeoPrompts.id, text: aeoPrompts.text, intent: aeoPrompts.intent, topic: aeoPrompts.topic })
    .from(aeoPrompts)
    .where(and(eq(aeoPrompts.workspaceId, workspaceId), eq(aeoPrompts.active, true)))
    .orderBy(asc(aeoPrompts.createdAt), asc(aeoPrompts.id));
}
