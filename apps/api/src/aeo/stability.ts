import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AeoProbeObservation, AeoStability } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts, brandProfiles, llmCostLedger } from "../db/schema.js";

/** The subset of an `aeo_probe_runs` row needed for aggregation. */
export interface ProbeRowLite {
  promptId: string;
  engineSlot: string;
  engine: string;
  model?: string;
  runIndex: number;
  status: "ok" | "error";
  brandMentioned: boolean;
  brandCited: boolean;
  observation: AeoProbeObservation;
  costUsd: number;
  costIsEstimate: boolean;
  /** A resumed sample can contain both estimated and provider-reported charges in its ledger. */
  estimatedCostUsd?: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  fallbackFrom: string | null;
}

export interface PromptLite {
  id: string;
  text: string;
  intent: string;
  topic: string;
}

export interface CountedItem {
  name: string;
  /** Number of successful runs that cited / mentioned it (not raw occurrences). */
  runs: number;
}

export interface ExcludedNonCompetitor extends CountedItem {
  category: NonCompetitorCategory;
}

/* ------------------------------------------------------------------ */
/* Non-competitor filter                                               */
/* ------------------------------------------------------------------ */

export type NonCompetitorCategory =
  | "own_brand"
  | "analytics_platform"
  | "review_site"
  | "ai_engine"
  | "community_or_media"
  | "infrastructure_or_automation";

/**
 * Names the competitor extractor returns that are not competing vendors (M1 eval §7: GA4, Google Search Console,
 * G2, Capterra and ChatGPT were counted as "competitors"). Matched on an alphanumeric-only lowercase key.
 */
const NON_COMPETITORS: Record<Exclude<NonCompetitorCategory, "own_brand">, string[]> = {
  analytics_platform: [
    "ga4", "google analytics", "google analytics 4", "google search console", "search console", "gsc",
    "search console insights", "looker studio", "google looker studio", "bing webmaster tools", "google tag manager",
  ],
  review_site: ["g2", "capterra", "trustradius", "gartner", "gartner peer insights", "crunchbase", "product hunt", "getapp"],
  ai_engine: [
    "chatgpt", "openai", "perplexity", "perplexity ai", "gemini", "google gemini", "claude", "anthropic", "copilot",
    "microsoft copilot", "google ai overviews", "ai overviews", "google ai mode", "ai mode", "grok", "meta ai", "deepseek",
  ],
  community_or_media: ["reddit", "linkedin", "youtube", "wikipedia", "hacker news", "stack overflow", "quora", "medium", "x", "twitter"],
  infrastructure_or_automation: ["cloudflare", "zapier", "make", "n8n", "apache airflow", "airflow", "cursor", "serpapi", "github"],
};

const competitorKey = (name: string): string => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const NON_COMPETITOR_INDEX = new Map<string, NonCompetitorCategory>(
  Object.entries(NON_COMPETITORS).flatMap(([cat, names]) => names.map((n) => [competitorKey(n), cat as NonCompetitorCategory])),
);

/** Category when `name` is not a competing vendor (own brand, analytics, review sites, AI engines, …); null = competitor. */
export function nonCompetitorCategory(name: string, ownBrandNames: string[] = []): NonCompetitorCategory | null {
  const key = competitorKey(name);
  if (!key) return null;
  if (ownBrandNames.some((b) => competitorKey(b) === key)) return "own_brand";
  return NON_COMPETITOR_INDEX.get(key) ?? null;
}

/** Repeated, successful answers from the same model in every slot. */
export function hasRepeatedSamples(rows: ProbeRowLite[], slots: string[]) {
  return slots.length > 0 && slots.every(slot => {
    const samples = rows.filter(r => r.engineSlot === slot);
    return samples.every(r => r.status === "ok" && !r.fallbackFrom)
      && new Set(samples.map(r => r.runIndex)).size >= 2
      && new Set(samples.map(r => JSON.stringify([r.engine, r.model]))).size === 1;
  });
}

export interface AeoPromptSummary {
  repeated: boolean;
  promptId: string;
  text: string;
  intent: string;
  topic: string;
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  /** Brand mention rate over successful runs across all engines; null when no run succeeded. */
  mentionRate: number | null;
  /** e.g. "2/6" across engines. */
  label: string;
  citedRuns: number;
  citationRate: number | null;
  byEngine: AeoStability[];
  topCitedDomains: CountedItem[];
  topCompetitors: CountedItem[];
  costUsd: number;
  /** True when any run's cost was estimated rather than provider-reported. */
  costIsEstimate: boolean;
  inputTokens: number;
  outputTokens: number;
}

export interface AeoEngineSlotSummary {
  slot: string;
  /** Exact engine strings that answered in this slot (incl. fallbacks), most frequent first. */
  engines: string[];
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  mentionRate: number | null;
  fallbackRuns: number;
}

export interface AeoSummary {
  batchId: string;
  prompts: AeoPromptSummary[];
  overall: {
    runs: number;
    okRuns: number;
    errorRuns: number;
    mentions: number;
    mentionRate: number | null;
    citedRuns: number;
    citationRate: number | null;
  };
  engineSlots: AeoEngineSlotSummary[];
  /** Exact engine strings used across the batch (from successful and fallback runs). */
  enginesUsed: string[];
  topCitedDomains: CountedItem[];
  competitorOverlap: { name: string; together: number; withoutBrand: number }[];
  /** Competing vendors only (non-competitors filtered out, see nonCompetitorCategory). */
  topCompetitors: CountedItem[];
  /** Names the extractor returned that are not competitors (analytics, review sites, AI engines, own brand, …). */
  excludedNonCompetitors: ExcludedNonCompetitor[];
  cost: {
    totalUsd: number;
    estimatedUsd: number;
    reportedUsd: number;
    costIsEstimate: boolean;
    inputTokens: number;
    outputTokens: number;
    avgLatencyMs: number;
  };
}

const rate = (num: number, den: number): number | null => (den > 0 ? Number((num / den).toFixed(4)) : null);
const usd = (x: number): number => Number(x.toFixed(6));

/** Engines ordered by frequency, then name — exact strings preserved. */
function rankedEngines(rows: ProbeRowLite[]): string[] {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.status === "ok") counts.set(r.engine, (counts.get(r.engine) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([e]) => e);
}

/** Count per-run presence of names (alphanumeric case-insensitive key, so "Otterly.AI"/"OtterlyAI" merge; first spelling kept). */
function countPerRun(lists: string[][], topN: number): CountedItem[] {
  const counts = new Map<string, CountedItem>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (const raw of list) {
      const key = competitorKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const item = counts.get(key) ?? { name: raw.trim(), runs: 0 };
      item.runs++;
      counts.set(key, item);
    }
  }
  return [...counts.values()].sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)).slice(0, topN);
}

/**
 * Multi-sample stability per prompt × engine slot. Runs within a slot are grouped even when a fallback
 * engine answered some of them; `engine` then lists every exact engine string used (" | " separated).
 * `label` is "k/n" over *successful* runs (errored runs are not silently counted as "not mentioned").
 */
export function computeStability(rows: ProbeRowLite[]): AeoStability[] {
  const groups = new Map<string, ProbeRowLite[]>();
  for (const r of rows) {
    const key = `${r.promptId}\u0000${r.engineSlot}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const out: AeoStability[] = [];
  for (const list of groups.values()) {
    const first = list[0]!;
    const ok = list.filter((r) => r.status === "ok");
    const mentions = ok.filter((r) => r.brandMentioned).length;
    const engines = rankedEngines(list);
    out.push({
      promptId: first.promptId,
      engine: engines.length > 0 ? engines.join(" | ") : `${first.engineSlot} (no successful runs)`,
      runs: ok.length,
      mentions,
      label: `${mentions}/${ok.length}`,
      mentionRate: ok.length > 0 ? Number((mentions / ok.length).toFixed(4)) : 0,
    });
  }
  return out.sort((a, b) => a.promptId.localeCompare(b.promptId) || a.engine.localeCompare(b.engine));
}

export function summarizeProbeRows(
  batchId: string,
  rows: ProbeRowLite[],
  prompts: PromptLite[],
  topN = 5,
  opts: { ownBrandNames?: string[]; knownCompetitors?: string[] } = {},
): AeoSummary {
  const ownBrandNames = opts.ownBrandNames ?? [];
  const known = new Set((opts.knownCompetitors ?? []).map(competitorKey));
  const categoryOf = (name: string) => {
    const category = nonCompetitorCategory(name, ownBrandNames);
    return category !== "own_brand" && known.has(competitorKey(name)) ? null : category;
  };
  const competitorsOnly = (names: string[]) => names.filter((n) => categoryOf(n) === null);
  const nonCompetitorsOnly = (names: string[]) => names.filter((n) => categoryOf(n) !== null);
  const stability = computeStability(rows);
  const byPrompt = new Map<string, ProbeRowLite[]>();
  for (const r of rows) {
    const list = byPrompt.get(r.promptId) ?? [];
    list.push(r);
    byPrompt.set(r.promptId, list);
  }
  const slots = [...new Set(rows.map((r) => r.engineSlot))].sort();
  const promptSummaries: AeoPromptSummary[] = prompts
    .filter((p) => byPrompt.has(p.id))
    .map((p) => {
      const list = byPrompt.get(p.id) ?? [];
      const ok = list.filter((r) => r.status === "ok");
      const mentions = ok.filter((r) => r.brandMentioned).length;
      const cited = ok.filter((r) => r.brandCited).length;
      return {
        repeated: hasRepeatedSamples(list, slots),
        promptId: p.id,
        text: p.text,
        intent: p.intent,
        topic: p.topic,
        runs: list.length,
        okRuns: ok.length,
        errorRuns: list.length - ok.length,
        mentions,
        mentionRate: rate(mentions, ok.length),
        label: `${mentions}/${ok.length}`,
        citedRuns: cited,
        citationRate: rate(cited, ok.length),
        byEngine: stability.filter((s) => s.promptId === p.id),
        topCitedDomains: countPerRun(ok.map((r) => r.observation.citedDomains), topN),
        topCompetitors: countPerRun(ok.map((r) => competitorsOnly(r.observation.competitorsMentioned)), topN),
        costUsd: usd(list.reduce((s, r) => s + r.costUsd, 0)),
        costIsEstimate: list.some((r) => r.costIsEstimate && r.costUsd > 0),
        inputTokens: list.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: list.reduce((s, r) => s + r.outputTokens, 0),
      };
    });

  const engineSlots: AeoEngineSlotSummary[] = slots.map((slot) => {
    const list = rows.filter((r) => r.engineSlot === slot);
    const ok = list.filter((r) => r.status === "ok");
    const mentions = ok.filter((r) => r.brandMentioned).length;
    return {
      slot,
      engines: rankedEngines(list),
      runs: list.length,
      okRuns: ok.length,
      errorRuns: list.length - ok.length,
      mentions,
      mentionRate: rate(mentions, ok.length),
      fallbackRuns: ok.filter((r) => r.fallbackFrom).length,
    };
  });

  const ok = rows.filter((r) => r.status === "ok");
  const mentions = ok.filter((r) => r.brandMentioned).length;
  const cited = ok.filter((r) => r.brandCited).length;
  const estimatedUsd = rows.reduce((s, r) => s + (r.estimatedCostUsd ?? (r.costIsEstimate ? r.costUsd : 0)), 0);
  const topCompetitors = countPerRun(ok.map((r) => competitorsOnly(r.observation.competitorsMentioned)), 10);
  const reportedUsd = rows.reduce((s, r) => s + r.costUsd, 0) - estimatedUsd;

  return {
    batchId,
    prompts: promptSummaries,
    overall: {
      runs: rows.length,
      okRuns: ok.length,
      errorRuns: rows.length - ok.length,
      mentions,
      mentionRate: rate(mentions, ok.length),
      citedRuns: cited,
      citationRate: rate(cited, ok.length),
    },
    engineSlots,
    enginesUsed: rankedEngines(rows),
    topCitedDomains: countPerRun(ok.map((r) => r.observation.citedDomains), 10),
    topCompetitors,
    competitorOverlap: topCompetitors.map(({ name, runs }) => {
      const together = ok.filter(r => r.brandMentioned &&
        r.observation.competitorsMentioned.some(n => competitorKey(n) === competitorKey(name))).length;
      return { name, together, withoutBrand: runs - together };
    }),
    excludedNonCompetitors: countPerRun(ok.map((r) => nonCompetitorsOnly(r.observation.competitorsMentioned)), 20).map((c) => ({
      ...c,
      category: categoryOf(c.name) ?? "community_or_media",
    })),
    cost: {
      totalUsd: usd(estimatedUsd + reportedUsd),
      estimatedUsd: usd(estimatedUsd),
      reportedUsd: usd(reportedUsd),
      costIsEstimate: estimatedUsd > 0,
      inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
      outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
      avgLatencyMs: ok.length > 0 ? Math.round(ok.reduce((s, r) => s + r.latencyMs, 0) / ok.length) : 0,
    },
  };
}

/* ------------------------------------------------------------------ */
/* DB loaders                                                          */
/* ------------------------------------------------------------------ */

async function loadBatchRows(db: Db, batchId: string, workspaceId?: string) {
  return db
    .select({
      id: aeoProbeRuns.id,
      promptId: aeoProbeRuns.promptId,
      engineSlot: aeoProbeRuns.engineSlot,
      engine: aeoProbeRuns.engine,
      model: aeoProbeRuns.model,
      runIndex: aeoProbeRuns.runIndex,
      status: aeoProbeRuns.status,
      brandMentioned: aeoProbeRuns.brandMentioned,
      brandCited: aeoProbeRuns.brandCited,
      observation: aeoProbeRuns.observation,
      costUsd: aeoProbeRuns.costUsd,
      costIsEstimate: aeoProbeRuns.costIsEstimate,
      inputTokens: aeoProbeRuns.inputTokens,
      outputTokens: aeoProbeRuns.outputTokens,
      latencyMs: aeoProbeRuns.latencyMs,
      fallbackFrom: aeoProbeRuns.fallbackFrom,
    })
    .from(aeoProbeRuns)
    .where(and(eq(aeoProbeRuns.batchId, batchId), workspaceId ? eq(aeoProbeRuns.workspaceId, workspaceId) : undefined))
    .orderBy(asc(aeoProbeRuns.promptId), asc(aeoProbeRuns.engineSlot), asc(aeoProbeRuns.runIndex));
}

/** k/n mention stability per prompt × engine slot for one probe batch. */
export async function aeoStability(db: Db, batchId: string): Promise<AeoStability[]> {
  return computeStability(await loadBatchRows(db, batchId));
}

/** Per-prompt + overall mention/citation rates, top cited domains & competitors, engines and costs for one batch. */
export async function aeoSummary(db: Db, batchId: string, workspaceId?: string): Promise<AeoSummary> {
  const [samples, costs] = await Promise.all([
    loadBatchRows(db, batchId, workspaceId),
    db.select({
      id: aeoProbeRuns.id,
      costUsd: sql<number>`sum(${llmCostLedger.costUsd})::float8`,
      estimated: sql<number>`coalesce(sum(${llmCostLedger.costUsd}) filter (where ${llmCostLedger.costIsEstimate}), 0)::float8`,
      inputTokens: sql<number>`sum(${llmCostLedger.inputTokens})::float8`,
      outputTokens: sql<number>`sum(${llmCostLedger.outputTokens})::float8`,
      anySuccess: sql<boolean>`bool_or(${llmCostLedger.success})`,
    }).from(llmCostLedger)
      .innerJoin(aeoProbeRuns, and(eq(aeoProbeRuns.id, llmCostLedger.aeoProbeRunId), eq(aeoProbeRuns.workspaceId, llmCostLedger.workspaceId)))
      .where(and(eq(aeoProbeRuns.batchId, batchId), eq(llmCostLedger.purpose, "aeo_probe"), workspaceId ? eq(aeoProbeRuns.workspaceId, workspaceId) : undefined))
      .groupBy(aeoProbeRuns.id),
  ]);
  const bySample = new Map(costs.map((r) => [r.id, r]));
  const rows: ProbeRowLite[] = samples.map((sample) => {
    const cost = bySample.get(sample.id);
    if (!cost) return sample; // Historical imports and providers without a ledger.
    const missingSuccess = sample.status === "ok" && !cost.anySuccess;
    const estimatedCostUsd = cost.estimated + (missingSuccess && sample.costIsEstimate ? sample.costUsd : 0);
    return { ...sample, costUsd: cost.costUsd + (missingSuccess ? sample.costUsd : 0), estimatedCostUsd, costIsEstimate: estimatedCostUsd > 0,
      inputTokens: cost.inputTokens + (missingSuccess ? sample.inputTokens : 0), outputTokens: cost.outputTokens + (missingSuccess ? sample.outputTokens : 0) };
  });
  const [batchRow] = workspaceId ? [{ workspaceId }] : await db
    .select({ workspaceId: aeoProbeRuns.workspaceId })
    .from(aeoProbeRuns)
    .where(eq(aeoProbeRuns.batchId, batchId))
    .limit(1);
  const ownBrandNames: string[] = [];
  const knownCompetitors: string[] = [];
  if (batchRow) {
    const [profile] = await db
      .select({ profile: brandProfiles.profile })
      .from(brandProfiles)
      .where(and(eq(brandProfiles.workspaceId, batchRow.workspaceId), eq(brandProfiles.active, true)))
      .orderBy(desc(brandProfiles.version))
      .limit(1);
    if (profile) {
      ownBrandNames.push(profile.profile.brandName, profile.profile.domain);
      knownCompetitors.push(...profile.profile.competitors);
    }
  }
  const promptIds = [...new Set(rows.map((r) => r.promptId))];
  const prompts =
    promptIds.length === 0
      ? []
      : await db
          .select({ id: aeoPrompts.id, text: aeoPrompts.text, intent: aeoPrompts.intent, topic: aeoPrompts.topic })
          .from(aeoPrompts)
          .where(and(inArray(aeoPrompts.id, promptIds), batchRow ? eq(aeoPrompts.workspaceId, batchRow.workspaceId) : undefined))
          .orderBy(asc(aeoPrompts.createdAt), asc(aeoPrompts.id));
  return summarizeProbeRows(batchId, rows, prompts, 5, { ownBrandNames: ownBrandNames.filter(Boolean), knownCompetitors });
}
