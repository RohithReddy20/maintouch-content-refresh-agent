/** Pure helpers for the GSC prioritization table (unit-tested in priority.test.ts). */
import { humanize, pathOf, plural } from "$lib/format";

export type ExclusionKind = "run_lock" | "cooldown" | "locked" | "cluster_in_flight" | "cluster" | "other";

export interface Exclusion {
  kind: ExclusionKind;
  label: string;
  detail: string | null;
  /** Run that holds the page (run lock only). */
  runId: string | null;
}

const afterFirstColon = (s: string): string | null => {
  const i = s.indexOf(":");
  return i < 0 ? null : s.slice(i + 1) || null;
};

/**
 * Guard reasons the prioritizer attaches to `breakdown.exclusionReasons`:
 * `active_run:<state>:<runId>`, `cooldown_until:<YYYY-MM-DD>`, `locked_page[:<reason>]`, `locked_path:<path>`,
 * `cannibalization_cluster_in_flight:<url>`, `cannibalization_cluster_with:<url>`. Unknown reasons are humanized.
 */
export function parseExclusion(reason: string): Exclusion {
  const code = reason.split(":", 1)[0] ?? reason;
  const rest = afterFirstColon(reason);
  switch (code) {
    case "active_run": {
      const [state, runId] = (rest ?? "").split(":");
      return { kind: "run_lock", label: "Run in flight", detail: state ? `(${humanize(state).toLowerCase()})` : null, runId: runId || null };
    }
    case "cooldown_until":
      return { kind: "cooldown", label: "Cooldown", detail: rest ? `until ${rest}` : null, runId: null };
    case "older_import":
      return { kind: "other", label: "Missing from latest scan", detail: "Check the live page and scan again", runId: null };
    case "no_editable_content":
      return { kind: "other", label: "No editable text sections", detail: null, runId: null };
    case "locked_page":
      return { kind: "locked", label: "Locked page", detail: rest ? `(${rest})` : null, runId: null };
    case "locked_path":
      return { kind: "locked", label: "Locked path", detail: rest, runId: null };
    case "cannibalization_cluster_in_flight":
      return { kind: "cluster_in_flight", label: "Cluster in flight", detail: rest ? `with ${pathOf(rest)}` : null, runId: null };
    case "cannibalization_cluster_with":
      return { kind: "cluster", label: "Same cluster as selected", detail: rest ? pathOf(rest) : null, runId: null };
    default:
      return { kind: "other", label: humanize(code), detail: rest, runId: null };
  }
}

export type RowStatus = "selected" | "excluded" | "eligible";

export function rowStatus(item: { pageId: string; breakdown: { excluded: boolean } }, selectedIds: ReadonlySet<string>): RowStatus {
  if (selectedIds.has(item.pageId)) return "selected";
  if (item.breakdown.excluded) return "excluded";
  return "eligible";
}

/** The refresh run that holds this page, from its run-lock exclusion (null when none). */
export function runIdOf(reasons: readonly string[]): string | null {
  for (const r of reasons) {
    const p = parseExclusion(r);
    if (p.kind === "run_lock" && p.runId) return p.runId;
  }
  return null;
}

export const SCORE_COMPONENTS = [
  { key: "gscDecay", label: "Decay", hint: "Clicks lost or CTR drop, recent 4 weeks against the prior 8" },
  { key: "strikingDistance", label: "Striking distance", hint: "Queries averaging position 8 to 20 with real impressions" },
  { key: "aeoGap", label: "AEO gap", hint: "Relevance to audience questions where answer engines don't name the brand" },
  { key: "staleness", label: "Staleness", hint: "Age since last modification, plus a bump for an outdated year" },
] as const;

export type ComponentKey = (typeof SCORE_COMPONENTS)[number]["key"];

export interface ScorePart {
  key: ComponentKey;
  label: string;
  hint: string;
  /** 0..1 component value as the API reports it. */
  value: number;
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

export function scoreParts(b: Record<ComponentKey, number>): ScorePart[] {
  return SCORE_COMPONENTS.map((c) => ({ key: c.key, label: c.label, hint: c.hint, value: clamp01(b[c.key]) }));
}

/** The largest raw component (ties keep the listed order), or null when every component is 0. Not its weighted share. */
export function strongestPart(b: Record<ComponentKey, number>): ScorePart | null {
  let best: ScorePart | null = null;
  for (const p of scoreParts(b)) if (p.value > 0 && (!best || p.value > best.value)) best = p;
  return best;
}

/** Relative change from a to b as a ratio (−0.39 = 39% down); null when there is no baseline. */
export function change(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return null;
  return (b - a) / a;
}

/** "Aug 10" from "2026-08-10" (UTC, so the date never shifts with the viewer's timezone). */
export function shortDay(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** "Aug 10 to Aug 31". */
export function windowLabel(w: { from: string; to: string }): string {
  return w.from === w.to ? shortDay(w.from) : `${shortDay(w.from)} to ${shortDay(w.to)}`;
}

/** Row counts per status (for the table filter). */
export function countByStatus(items: readonly { pageId: string; breakdown: { excluded: boolean } }[], selectedIds: ReadonlySet<string>) {
  const counts: Record<RowStatus, number> = { selected: 0, excluded: 0, eligible: 0 };
  for (const it of items) counts[rowStatus(it, selectedIds)]++;
  return counts;
}

interface ReasonInput {
  declineMetric?: "clicks" | "adjusted_ctr";
  gscDecay: number;
  strikingDistance: number;
  aeoGap: number;
  staleness: number;
  strikingQueries: readonly unknown[];
  matchedAeoPrompts: readonly { mentionRate: number }[];
}

/** A ranking signal is a reason to inspect a page. Some changes fall outside a body refresh. */
export function suggestedCheck(b: ReasonInput): string {
  const part = strongestPart(b);
  if (!part || part.value < REASON_FLOOR) return "Check the page for a specific problem before requesting a draft.";
  switch (part.key) {
    case "gscDecay":
      return b.declineMetric === "adjusted_ctr"
        ? "Check the search snippet first. Compare the title and description with the queries. A body refresh leaves both unchanged."
        : "Compare impressions and positions for the queries that lost clicks. A drop in demand alone may need no edit.";
    case "strikingDistance":
      return "Compare the top queries with the opening paragraph. Check whether it answers the reader’s question directly.";
    case "aeoGap":
      return "Read the sampled answers and check whether a missing detail belongs here. Verify it against a source before adding it.";
    case "staleness":
      return "Check dated statements against their sources. Leave the page alone if the information is still accurate.";
  }
}

/** Signals below this barely move the score, so they don't earn a word in the reason. */
const REASON_FLOOR = 0.1;

/**
 * Why a page ranks, in words with units, strongest signal first:
 * "4 queries in striking distance, missing from AI answers to 3 related audience questions".
 */
export function reasonText(b: ReasonInput, brand: string): string {
  const parts: { value: number; text: string }[] = [];
  const striking = b.strikingQueries.length;
  if (striking > 0) {
    parts.push({ value: b.strikingDistance, text: `${plural(striking, "query", "queries")} in striking distance` });
  }
  if (b.gscDecay >= REASON_FLOOR) parts.push({ value: b.gscDecay, text: b.declineMetric === "adjusted_ctr" ? "position-adjusted click-through rate declining" : b.declineMetric === "clicks" ? "search clicks declining" : "search performance declining" });
  const unnamed = b.matchedAeoPrompts.filter((m) => m.mentionRate <= 0).length;
  const matched = b.matchedAeoPrompts.length;
  if (unnamed > 0) {
    parts.push({ value: b.aeoGap, text: `missing from AI answers to ${plural(unnamed, "related audience question")}` });
  } else if (matched > 0 && b.aeoGap >= REASON_FLOOR) {
    parts.push({ value: b.aeoGap, text: `${brand} rarely named for ${plural(matched, "related audience question")}` });
  }
  if (b.staleness >= REASON_FLOOR) parts.push({ value: b.staleness, text: "older content or a past year in the heading" });
  if (parts.length === 0) return "No strong signal for an edit";
  const text = parts
    .sort((x, y) => y.value - x.value)
    .map((p) => p.text)
    .join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface StatusWords {
  /** selected = in the next batch; awaiting = a refresh waits for your approval; held = a guard holds it back. */
  tone: "selected" | "awaiting" | "held" | "eligible";
  text: string;
}

/** The row's cooldown, lock or selection state, in words. */
export function statusWords(status: RowStatus, reasons: readonly string[], limit: number): StatusWords[] {
  if (status === "selected") return [{ tone: "selected", text: "In the next batch" }];
  if (status === "eligible") return [{ tone: "eligible", text: `Eligible, below the top ${limit}` }];
  if (reasons.length === 0) return [{ tone: "held", text: "Held back" }];
  return reasons.map((reason) => {
    if (reason === "insufficient_evidence") return { tone: "held", text: "Too little evidence for automatic selection" };
    const p = parseExclusion(reason);
    switch (p.kind) {
      case "run_lock": {
        const state = reason.split(":")[1] ?? "";
        if (state === "awaiting_approval") return { tone: "awaiting", text: "Refresh awaiting your approval" };
        return { tone: "held", text: state ? `Refresh in progress, ${humanize(state).toLowerCase()}` : "Refresh in progress" };
      }
      case "cooldown": {
        const day = reason.split(":")[1];
        return { tone: "held", text: day ? `Cooling down until ${shortDay(day)}` : "Cooling down" };
      }
      case "locked":
        return { tone: "held", text: p.detail ? `${p.label} ${p.detail}` : p.label };
      case "cluster_in_flight":
        return { tone: "held", text: `Waits for ${p.detail?.replace(/^with /, "") ?? "a page"} in the same topic, being refreshed` };
      case "cluster":
        return { tone: "held", text: `Same topic as ${p.detail ?? "a selected page"}, which is selected` };
      default:
        return { tone: "held", text: p.detail ? `${p.label}: ${p.detail}` : p.label };
    }
  });
}
