/** Pure helpers for the AEO matrix and competitor panel (unit-tested in aeo.test.ts). */
import { humanize } from "$lib/format";

/** How a prompt × engine cell reads: never named, sometimes, always, or no successful sample to judge. */
export type StabilityTone = "gap" | "partial" | "full" | "none";

export function stabilityTone(mentions: number, okRuns: number): StabilityTone {
  if (okRuns <= 0) return "none";
  if (mentions <= 0) return "gap";
  if (mentions >= okRuns) return "full";
  return "partial";
}

/** Sample dots for a cell: one per successful sample, filled when the brand was named in it. */
export function stabilityDots(mentions: number, okRuns: number): boolean[] {
  return Array.from({ length: Math.max(0, okRuns) }, (_, i) => i < mentions);
}

interface SampleLike {
  engine: string;
  engineFamily: string;
  model: string;
  fallbackFrom: string | null;
}

interface SlotSummaryLike {
  slot: string;
  engines: string[];
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  fallbackRuns: number;
}

export interface EngineColumn {
  slot: string;
  /** Exact engine string that answered most samples in this slot. */
  engine: string;
  /** Model and provider family reported on those samples (null when no sample carries them). */
  model: string | null;
  family: string | null;
  /** Other exact engine strings that answered some samples (fallbacks). */
  otherEngines: string[];
  mixed?: boolean;
  runs: number;
  okRuns: number;
  errorRuns: number;
  mentions: number;
  fallbackRuns: number;
}

/**
 * One column per engine slot, labelled with what the API reports: the slot's most frequent exact engine string, and
 * the model/family carried by samples from that engine. Slots missing from the summary are skipped.
 */
export function engineColumns(
  slotOrder: readonly string[],
  engineSlots: readonly SlotSummaryLike[],
  samplesBySlot: ReadonlyMap<string, readonly SampleLike[]>,
): EngineColumn[] {
  const out: EngineColumn[] = [];
  for (const slot of slotOrder) {
    const s = engineSlots.find((e) => e.slot === slot);
    if (!s) continue;
    const samples = samplesBySlot.get(slot) ?? [];
    const engine = s.engines[0] ?? samples[0]?.engine ?? slot;
    const primary = samples.find((x) => x.engine === engine && !x.fallbackFrom) ?? samples.find((x) => x.engine === engine);
    out.push({
      slot,
      engine,
      model: primary?.model || null,
      family: primary?.engineFamily || null,
      otherEngines: s.engines.slice(1),
      mixed: s.engines.length > 1 || new Set(samples.filter(x => s.engines.includes(x.engine)).map(x => x.model)).size > 1,
      runs: s.runs,
      okRuns: s.okRuns,
      errorRuns: s.errorRuns,
      mentions: s.mentions,
      fallbackRuns: s.fallbackRuns,
    });
  }
  return out;
}

/** Every sample in the matrix grouped by engine slot, in slot order of first appearance. */
export function samplesBySlot<S>(rows: readonly { slots: readonly { slot: string; samples: readonly S[] }[] }[]): Map<string, S[]> {
  const out = new Map<string, S[]>();
  for (const row of rows) for (const cell of row.slots) out.set(cell.slot, [...(out.get(cell.slot) ?? []), ...cell.samples]);
  return out;
}

/** Slot ids across the matrix, in the order the API returns them. */
export function slotOrder(rows: readonly { slots: readonly { slot: string }[] }[]): string[] {
  const seen: string[] = [];
  for (const row of rows) for (const cell of row.slots) if (!seen.includes(cell.slot)) seen.push(cell.slot);
  return seen;
}

/** "Maintouch is named in 0 of 48 answers" over successful answers. */
export function mentionHeadline(brand: string, mentions: number, okRuns: number): string {
  if (okRuns <= 0) return `No answer engine returned a usable answer, so ${brand}'s visibility is unknown`;
  const noun = okRuns === 1 ? "answer" : "answers";
  return `${brand} is named in ${mentions} of ${okRuns} ${noun}`;
}

const CATEGORY_LABELS: Record<string, string> = {
  own_brand: "Own brand",
  analytics_platform: "Analytics platform",
  review_site: "Review site",
  ai_engine: "AI engine",
  community_or_media: "Community or media",
  infrastructure_or_automation: "Infrastructure or automation",
};

export function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? humanize(category);
}

export interface ExcludedGroup<T> {
  category: string;
  label: string;
  items: T[];
  /** Highest single count in the group (groups sort by it). */
  top: number;
}

/** Excluded names grouped by category; groups by their strongest name, names by count then name. */
export function groupExcluded<T extends { name: string; runs: number; category: string }>(items: readonly T[]): ExcludedGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const it of items) groups.set(it.category, [...(groups.get(it.category) ?? []), it]);
  return [...groups.entries()]
    .map(([category, list]) => {
      const sorted = [...list].sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
      return { category, label: categoryLabel(category), items: sorted, top: sorted[0]?.runs ?? 0 };
    })
    .sort((a, b) => b.top - a.top || a.label.localeCompare(b.label));
}

/** Short batch id for headers ("9deccf6c"). */
export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : "—";
}

/** True when the excerpt is the whole answer (the API truncates to a fixed number of characters). */
export function isFullAnswer(excerpt: string, answerChars: number): boolean {
  return excerpt.length >= answerChars;
}

/** The hero line: "Named in 0 of 48 answers" over successful answers. */
export function namedHeadline(mentions: number, okRuns: number): string {
  if (okRuns <= 0) return "No usable answers in this batch";
  return `Named in ${mentions} of ${okRuns} ${okRuns === 1 ? "answer" : "answers"}`;
}

const ACRONYMS: Record<string, string> = { gpt: "GPT", ai: "AI", llm: "LLM", xai: "xAI" };

/**
 * A model id as people say it: "claude-sonnet-5-5" → "Claude Sonnet 5.5", "gpt-6.2-sol" → "GPT 6.2 Sol". Adjacent
 * numeric parts join as a version; 8-digit date stamps are dropped. Null when there is no model.
 */
export function modelName(model: string | null | undefined): string | null {
  if (!model) return null;
  const words: string[] = [];
  for (const part of model.split(/[-_\s]+/).filter(Boolean)) {
    const prev = words[words.length - 1];
    if (/^\d{8}$/.test(part)) continue;
    if (/^\d+$/.test(part) && prev !== undefined && /^\d+(\.\d+)*$/.test(prev)) {
      words[words.length - 1] = `${prev}.${part}`;
    } else if (/^[\d.]+$/.test(part)) {
      words.push(part);
    } else {
      const lower = part.toLowerCase();
      words.push(ACRONYMS[lower] ?? lower.charAt(0).toUpperCase() + lower.slice(1));
    }
  }
  return words.join(" ") || model;
}

const PROVIDERS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  perplexity: "Perplexity",
  xai: "xAI",
  meta: "Meta",
  mistral: "Mistral",
};

/** "openai" → "OpenAI". */
export function providerName(family: string | null | undefined): string | null {
  if (!family) return null;
  return PROVIDERS[family.toLowerCase()] ?? humanize(family);
}

export interface TextSegment {
  text: string;
  hit: boolean;
}

/** Split text so every case-insensitive occurrence of a term is its own segment (for highlighting a brand mention). */
export function highlightSegments(text: string, terms: readonly (string | null | undefined)[]): TextSegment[] {
  const clean = [...new Set(terms.filter((t): t is string => !!t && t.trim().length > 1).map((t) => t.trim()))].sort(
    (a, b) => b.length - a.length,
  );
  if (!text || clean.length === 0) return text ? [{ text, hit: false }] : [];
  const re = new RegExp(`(${clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  const out: TextSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at), hit: false });
    out.push({ text: m[0], hit: true });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

/**
 * An answer excerpt as plain reading text: blank lines collapsed, markdown emphasis, heading marks and code ticks
 * removed. The words are unchanged.
 */
export function plainAnswer(text: string): string {
  return text
    .replace(/\n\s*\n+/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/\*\*/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .trim();
}

/** "https://www.semrush.com/kb/549/" → "semrush.com/kb/549", capped at `max` characters. */
export function urlLabel(url: string, max = 48): string {
  let label = url;
  try {
    const u = new URL(url);
    label = `${u.host.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "")}`;
  } catch {
    // not a URL: show it as given
  }
  return label.length <= max ? label : `${label.slice(0, max - 1)}…`;
}

export type SampleTone = "ok" | "idle" | "bad";

/** One pixel per sample in run order: filled ok = named, hollow idle = not named, filled bad = the probe failed. */
export function sampleTones(samples: readonly { runIndex: number; status: string; brandMentioned: boolean }[]): SampleTone[] {
  return [...samples]
    .sort((a, b) => a.runIndex - b.runIndex)
    .map((s) => (s.status === "error" ? "bad" : s.brandMentioned ? "ok" : "idle"));
}

/**
 * The hero field: every probe in the batch, engine by engine, prompt by prompt, so each row of the field is one
 * engine and the columns follow the matrix's prompts.
 */
export function batchTones(
  rows: readonly { slots: readonly { slot: string; samples: readonly { runIndex: number; status: string; brandMentioned: boolean }[] }[] }[],
  slots: readonly string[],
): SampleTone[] {
  const out: SampleTone[] = [];
  for (const slot of slots) for (const row of rows) out.push(...sampleTones(row.slots.find((c) => c.slot === slot)?.samples ?? []));
  return out;
}
