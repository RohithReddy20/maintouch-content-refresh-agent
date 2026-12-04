/** Pure helpers for the GSC prioritization table (unit-tested in priority.test.ts). */
import { humanize, pathOf } from "$lib/format";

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
  { key: "aeoGap", label: "AEO gap", hint: "Relevance to buyer prompts where answer engines don't name the brand" },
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
