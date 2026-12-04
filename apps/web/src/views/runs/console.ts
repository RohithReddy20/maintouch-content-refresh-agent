/**
 * Pure helpers for the Runs & Reliability console (unit-tested in console.test.ts). Inputs are typed structurally
 * (only the fields a helper reads) so they accept the API client's response types without restating them.
 */
import { TERMINAL_RUN_STATES, type RunState } from "@maintouch/shared";
import { pathOf } from "$lib/format";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

/* ------------------------------------------------------------------ */
/* Health                                                              */
/* ------------------------------------------------------------------ */

const SEVERITY_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 };
const rank = (severity: string): number => SEVERITY_RANK[severity] ?? 3;

/** Critical first, then warning, then info; the API's order is kept within a severity. */
export function sortBySeverity<T extends { severity: string }>(alerts: readonly T[]): T[] {
  return alerts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a.severity) - rank(y.a.severity) || x.i - y.i)
    .map(({ a }) => a);
}

export interface AlertGroup<T> {
  kind: string;
  /** The worst severity in the group. */
  severity: string;
  alerts: T[];
}

/** Alerts of one kind together (10 cannibalization clusters read as one group), worst group first. */
export function groupAlerts<T extends { kind: string; severity: string }>(alerts: readonly T[]): AlertGroup<T>[] {
  const groups = new Map<string, AlertGroup<T>>();
  for (const a of sortBySeverity(alerts)) {
    const g = groups.get(a.kind);
    if (g) g.alerts.push(a);
    else groups.set(a.kind, { kind: a.kind, severity: a.severity, alerts: [a] });
  }
  return [...groups.values()];
}

export function statusTone(status: string | null | undefined): Tone {
  return status === "ok" ? "ok" : status === "degraded" ? "warn" : status === "critical" ? "bad" : "neutral";
}

export function severityTone(severity: string): Tone {
  return severity === "critical" ? "bad" : severity === "warning" ? "warn" : "info";
}

/** Site-level content findings the Brand & rules view owns; the console links there instead of repeating them. */
const BRAND_ALERT_KINDS: ReadonlySet<string> = new Set(["offer_copy_contradiction", "cannibalization_cluster"]);
export const isBrandAlert = (kind: string): boolean => BRAND_ALERT_KINDS.has(kind);

export interface QueueCounts {
  queued: number;
  active: number;
  failed: number;
  completed: number;
  retry: number;
}

/** Sum of every queue's counts, or null when the API has no engine (queues unavailable). */
export function queueTotals(queues: Record<string, QueueCounts> | null | undefined): QueueCounts | null {
  if (!queues) return null;
  const t: QueueCounts = { queued: 0, active: 0, failed: 0, completed: 0, retry: 0 };
  for (const q of Object.values(queues)) {
    t.queued += q.queued;
    t.active += q.active;
    t.failed += q.failed;
    t.completed += q.completed;
    t.retry += q.retry;
  }
  return t;
}

/* ------------------------------------------------------------------ */
/* Run step timeline                                                   */
/* ------------------------------------------------------------------ */

/** Pipeline order. `awaiting_approval` is the human gate (no run_steps row); the rest are durable steps. */
export const TIMELINE_STAGES = [
  "crawling",
  "prioritizing",
  "drafting",
  "verifying_claims",
  "evaluating",
  "awaiting_approval",
  "publishing",
] as const;

export interface StepAttempt {
  id: string;
  step: string;
  status: string;
  attempt: number;
  error: string | null;
  costUsd: number | string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export type StageStatus = "succeeded" | "failed" | "running" | "pending" | "skipped" | "current" | "passed" | "rejected";

export interface TimelineEntry<S extends StepAttempt = StepAttempt> {
  stage: string;
  gate: boolean;
  status: StageStatus;
  attempts: S[];
  retried: boolean;
  durationMs: number | null;
  costUsd: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
}

const toNum = (v: number | string | null | undefined): number => {
  const n = typeof v === "string" ? Number(v) : (v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function gateStatus(runState: string, publishingAttempts: number): StageStatus {
  if (runState === "awaiting_approval") return "current";
  if (runState === "rejected") return "rejected";
  if (runState === "publishing" || runState === "published" || publishingAttempts > 0) return "passed";
  return (TERMINAL_RUN_STATES as readonly string[]).includes(runState) ? "skipped" : "pending";
}

/**
 * One entry per pipeline stage (plus any unknown step names, appended), each with its attempts in order. A stage with
 * no attempts is `pending` while the run is live and `skipped` once the run is terminal.
 */
export function buildTimeline<S extends StepAttempt>(steps: readonly S[], runState: string): TimelineEntry<S>[] {
  const byStage = new Map<string, S[]>();
  for (const s of steps) {
    const list = byStage.get(s.step) ?? [];
    list.push(s);
    byStage.set(s.step, list);
  }
  for (const list of byStage.values()) list.sort((a, b) => a.attempt - b.attempt);

  const terminal = (TERMINAL_RUN_STATES as readonly string[]).includes(runState);
  const known = new Set<string>(TIMELINE_STAGES);
  const stages = [...TIMELINE_STAGES, ...[...byStage.keys()].filter((k) => !known.has(k))];

  return stages.map((stage): TimelineEntry<S> => {
    if (stage === "awaiting_approval") {
      return {
        stage,
        gate: true,
        status: gateStatus(runState, byStage.get("publishing")?.length ?? 0),
        attempts: [],
        retried: false,
        durationMs: null,
        costUsd: 0,
        startedAt: null,
        finishedAt: null,
        lastError: null,
      };
    }
    const attempts = byStage.get(stage) ?? [];
    const last = attempts.at(-1);
    const timed = attempts.filter((a) => a.durationMs !== null);
    const status: StageStatus = last
      ? last.status === "succeeded" || last.status === "failed" || last.status === "running"
        ? last.status
        : "pending"
      : terminal
        ? "skipped"
        : "pending";
    return {
      stage,
      gate: false,
      status,
      attempts,
      retried: attempts.length > 1,
      durationMs: timed.length ? timed.reduce((sum, a) => sum + (a.durationMs ?? 0), 0) : null,
      costUsd: attempts.reduce((sum, a) => sum + toNum(a.costUsd), 0),
      startedAt: attempts[0]?.startedAt ?? null,
      finishedAt: last?.finishedAt ?? null,
      lastError: [...attempts].reverse().find((a) => a.error)?.error ?? null,
    };
  });
}

export function timelineSummary(entries: readonly TimelineEntry[]): {
  attempts: number;
  retries: number;
  failures: number;
  durationMs: number;
  costUsd: number;
} {
  let attempts = 0;
  let retries = 0;
  let failures = 0;
  let durationMs = 0;
  let costUsd = 0;
  for (const e of entries) {
    attempts += e.attempts.length;
    retries += Math.max(0, e.attempts.length - 1);
    failures += e.attempts.filter((a) => a.status === "failed").length;
    durationMs += e.durationMs ?? 0;
    costUsd += e.costUsd;
  }
  return { attempts, retries, failures, durationMs, costUsd };
}

/* ------------------------------------------------------------------ */
/* Costs                                                               */
/* ------------------------------------------------------------------ */

/** Mean ledger cost of a refresh run (groupBy=run, attributed groups only), or null with no runs yet. */
export function avgRunCost(groups: readonly { key: string | null; costUsd: number }[] | null | undefined): { avgUsd: number; runs: number } | null {
  const runs = (groups ?? []).filter((g) => g.key !== null);
  if (!runs.length) return null;
  const total = runs.reduce((sum, g) => sum + g.costUsd, 0);
  return { avgUsd: Math.round((total / runs.length) * 1e6) / 1e6, runs: runs.length };
}

/** How much of a ledger row's USD is an estimate (Codex CLI reports no cost, so its calls are priced by estimate). */
export function estimateLevel(row: { costIsEstimate: boolean; allEstimated: boolean }): "none" | "partial" | "all" {
  if (row.allEstimated) return "all";
  return row.costIsEstimate ? "partial" : "none";
}

/* ------------------------------------------------------------------ */
/* Run locks                                                           */
/* ------------------------------------------------------------------ */

/** Runs that hold their page's run lock: every non-terminal state, including awaiting_approval. */
export function activeLocks<T extends { state: RunState | string }>(runs: readonly T[]): T[] {
  return runs.filter((r) => !(TERMINAL_RUN_STATES as readonly string[]).includes(r.state));
}

/* ------------------------------------------------------------------ */
/* Manual triggers                                                     */
/* ------------------------------------------------------------------ */

/** URLs or paths from a textarea: one per line (commas and spaces also split), trimmed, de-duplicated. */
export function parseUrlList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A refresh target as typed: a page id, or a URL or path to resolve to a crawled page. */
export function parsePageTarget(input: string): { kind: "id"; id: string } | { kind: "path"; path: string } | null {
  const s = input.trim();
  if (!s) return null;
  if (UUID_RE.test(s)) return { kind: "id", id: s.toLowerCase() };
  let path = /^https?:\/\//i.test(s) ? pathOf(s) : s.split(/[?#]/, 1)[0]!;
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, "") || "/";
  return { kind: "path", path };
}

export interface ErrorLike {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

export interface GuardFeedback {
  title: string;
  lines: string[];
  hint: string | null;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const field = (obj: unknown, key: string): unknown =>
  typeof obj === "object" && obj !== null ? (obj as Record<string, unknown>)[key] : undefined;

/** Inline explanation for a refused crawl or refresh: the 409/422 guards and the other expected refusals. */
export function guardFeedback(err: ErrorLike): GuardFeedback {
  switch (err.code) {
    case "guard_violation": {
      const violations = strings(field(err.details, "violations"));
      const locked = violations.some((v) => /lock/i.test(v));
      const cooldown = violations.some((v) => /cooldown/i.test(v));
      return {
        title: "The refresh guard refused this page",
        lines: violations.length ? violations : [err.message],
        hint: locked
          ? "Locked pages and paths are never refreshed. Unlock them in Brand & rules if that's intended."
          : cooldown
            ? "Tick the cooldown override to refresh this page anyway."
            : null,
      };
    }
    case "run_lock": {
      const skipped = field(err.details, "skipped");
      const lines = Array.isArray(skipped)
        ? skipped.map((s) => `${pathOf(String(field(s, "url") ?? ""))}: ${strings(field(s, "reasons")).join("; ")}`)
        : [err.message];
      return {
        title: "Every selected page already has an active run",
        lines,
        hint: "Finish or reject the active runs in the approval inbox first.",
      };
    }
    case "run_lock_error":
      return { title: "This page already has an active run", lines: [err.message], hint: "Finish or reject it in the approval inbox first." };
    case "no_candidates":
      return {
        title: "The prioritizer selected no page to refresh",
        lines: strings(field(err.details, "warnings")),
        hint: "Every candidate is excluded (locked, in cooldown or already running). Pick a specific page instead.",
      };
    case "worker_unavailable":
      return { title: "The worker isn't running", lines: [err.message], hint: "Start the API without WORKER_ENABLED=false or ENGINE_DISABLED." };
    case "invalid_urls":
      return { title: "Some URLs can't be crawled", lines: [err.message], hint: "Only on-site URLs of this workspace can be crawled." };
    case "validation_error": {
      const issues = Array.isArray(err.details) ? err.details : [];
      const lines = issues.map((i) => {
        const path = String(field(i, "path") ?? "");
        const msg = String(field(i, "message") ?? "");
        return path ? `${path}: ${msg}` : msg;
      });
      return { title: "The request was invalid", lines: lines.length ? lines : [err.message], hint: null };
    }
    case "not_found":
      return { title: "Not found", lines: [err.message], hint: null };
    default:
      return { title: err.message, lines: [], hint: null };
  }
}

/* ------------------------------------------------------------------ */
/* Publications                                                        */
/* ------------------------------------------------------------------ */

export interface PublicationRefs {
  mode: string | null;
  branch: string | null;
  commitSha: string | null;
  mergeSha: string | null;
  prUrl: string | null;
  revertRef: string | null;
  deliveryRef: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Adapter references a publication stores: externalRef plus `payload.details` (branch, SHAs, PR URL) and rollbackRef. */
export function publicationRefs(pub: { adapterType: string; externalRef: string | null; rollbackRef: string | null; payload: unknown }): PublicationRefs {
  const details = field(pub.payload, "details");
  const github = pub.adapterType === "github_pr";
  const prUrl = str(field(details, "prUrl")) ?? (github && /^https?:\/\//.test(pub.externalRef ?? "") ? pub.externalRef : null);
  return {
    mode: str(field(pub.payload, "mode")),
    branch: str(field(details, "branch")),
    commitSha: str(field(details, "commitSha")),
    mergeSha: str(field(details, "mergeSha")),
    prUrl,
    revertRef: pub.rollbackRef,
    deliveryRef: github ? null : pub.externalRef,
  };
}

/* ------------------------------------------------------------------ */
/* Display                                                             */
/* ------------------------------------------------------------------ */

export interface EvidenceFact {
  label: string;
  value: string;
}

const factLabel = (key: string): string => {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const primitive = (v: unknown): string | null => {
  if (typeof v === "string") return v.length ? v : null;
  if (typeof v === "number") return Number.isFinite(v) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(v) : null;
  if (typeof v === "boolean") return v ? "yes" : "no";
  return null;
};

/**
 * Flat, readable facts from an alert's `evidence` JSON: primitives, one level of nested objects ("Rows by source ·
 * fixture replay"), short primitive lists joined, and long or object lists as a count. Order follows the API.
 */
export function evidenceFacts(evidence: unknown, maxListItems = 4): EvidenceFact[] {
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return [];
  const facts: EvidenceFact[] = [];
  const visit = (key: string, v: unknown, depth: number) => {
    const p = primitive(v);
    if (p !== null) {
      facts.push({ label: key, value: p });
      return;
    }
    if (Array.isArray(v)) {
      if (!v.length) return;
      const prims = v.map(primitive);
      if (prims.every((x): x is string => x !== null)) {
        const shown = prims.slice(0, maxListItems).join(", ");
        facts.push({ label: key, value: prims.length > maxListItems ? `${shown} and ${prims.length - maxListItems} more` : shown });
      } else {
        facts.push({ label: key, value: `${v.length} ${v.length === 1 ? "item" : "items"}` });
      }
      return;
    }
    if (typeof v === "object" && v !== null && depth === 0) {
      for (const [k, inner] of Object.entries(v)) visit(`${key} · ${factLabel(k).toLowerCase()}`, inner, depth + 1);
    }
  };
  for (const [k, v] of Object.entries(evidence)) visit(factLabel(k), v, 0);
  return facts;
}

/** "12:30:14" (24-hour, local time): step timestamps need seconds. */
export function clock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

const PURPOSE_LABELS: Record<string, string> = {
  aeo_probe: "AEO probes",
  aeo_prompt_generation: "AEO prompt generation",
  aeo_competitor_extract: "AEO competitor extraction",
  brand_fact_extract: "Brand fact extraction",
  brand_profile_synthesis: "Brand profile synthesis",
  draft_hunks: "Drafting hunks",
  verify_claims: "Claim verification",
  judge: "Judge",
};

/** Readable name for a ledger purpose; unknown purposes fall back to sentence case. */
export function purposeLabel(purpose: string): string {
  return PURPOSE_LABELS[purpose] ?? factLabel(purpose);
}

const STAGE_LABELS: Record<string, string> = {
  verifying_claims: "Verifying claims",
  awaiting_approval: "Human approval",
};

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? factLabel(stage);
}

const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];

/** Plain words for the common 5-field cron shapes ("Mondays at 06:00 UTC"); anything else is returned as written. */
export function describeCron(expr: string | null | undefined, tz = "UTC"): string {
  if (!expr) return "—";
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return expr;
  const [mi, ho, dom, mon, dow] = f as [string, string, string, string, string];
  const everyMin = /^\*\/(\d+)$/.exec(mi);
  if (everyMin && ho === "*" && dom === "*" && mon === "*" && dow === "*") return `Every ${everyMin[1]} minutes`;
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(ho) || dom !== "*" || mon !== "*") return expr;
  const at = `${ho.padStart(2, "0")}:${mi.padStart(2, "0")} ${tz}`;
  if (dow === "*") return `Daily at ${at}`;
  if (/^\d$/.test(dow) && Number(dow) <= 7) return `${WEEKDAYS[Number(dow)]} at ${at}`;
  return expr;
}

const ALERT_KIND_LABELS: Record<string, string> = {
  gsc_token_missing: "GSC token missing",
  gsc_token_expired: "GSC token expired",
  gsc_sync_stale: "GSC sync is stale",
  gsc_fixture_mode: "GSC data source",
  crawl_stale: "Crawl is stale",
  runs_failed: "Failed runs",
  jobs_dead_lettered: "Dead-lettered jobs",
  offer_copy_contradiction: "Offer copy contradicts pricing",
  cannibalization_cluster: "Cannibalization clusters",
};

export function alertKindLabel(kind: string): string {
  return ALERT_KIND_LABELS[kind] ?? factLabel(kind);
}
