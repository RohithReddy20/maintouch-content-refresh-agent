/**
 * Pure helpers for the Approval Inbox: labels, the per-hunk invariant checklist, queue badges and publication refs.
 * Everything here reads API fields as they are (see docs/m2-api.md); nothing is invented.
 */
import {
  INVARIANT_IDS,
  type ChangeType,
  type ClaimStatus,
  type InvariantId,
  type InvariantReport,
  type RejectionReason,
  type RunState,
} from "@maintouch/shared";
import type { HunkView, Publication, RunListItem } from "$lib/api";

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

export const INVARIANT_LABELS: Record<InvariantId, string> = {
  internal_links_preserved: "Internal links preserved",
  url_canonical_unchanged: "URL and canonical unchanged",
  locked_content_untouched: "Locked content untouched",
  diff_budget: "Within the diff budget",
  banned_claims: "No banned claims",
  structure_and_anchor_match: "Structure and anchor match",
};

export const CHANGE_TYPE_LABELS: Record<ChangeType, string> = {
  update_stats: "Update stats",
  add_aeo_answer: "Add AEO answer",
  update_date_refs: "Update date references",
  tighten_structure: "Tighten structure",
  add_internal_link: "Add internal link",
  clarify_comparison: "Clarify comparison",
};

export const REJECTION_LABELS: Record<RejectionReason, string> = {
  factual_error: "Factual error",
  off_brand_voice: "Off-brand voice",
  wrong_intent: "Wrong search intent",
  unverified_claim: "Unverified claim",
  locked_cta_touched: "Touches a locked CTA or pricing line",
  too_aggressive: "Too aggressive",
  cannibalization_risk: "Cannibalization risk",
};

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
  verified: "Verified",
  needs_review: "Needs review",
  ungrounded: "Ungrounded",
};

export const CLAIM_STATUS_TONE: Record<ClaimStatus, "ok" | "warn" | "bad"> = {
  verified: "ok",
  needs_review: "warn",
  ungrounded: "bad",
};

/** Gate warnings ("judge_revise", "needs_review_claims:<n>") as sentences. Unknown codes pass through. */
export function warningLabel(code: string): string {
  if (code === "judge_revise") return "The judge asked for a revision";
  const m = /^needs_review_claims:(\d+)$/.exec(code);
  if (m) return Number(m[1]) === 1 ? "1 claim needs review" : `${m[1]} claims need review`;
  return code;
}

/** Gate reasons come back as lower-case sentences; capitalise the first letter for display. */
export function sentence(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/**
 * The drafter's evidence signals, with `fact:<uuid>` references counted instead of listed (the claim list already
 * shows each fact's statement and source). Other signals (`gsc:…`, `aeo:…`) are kept verbatim.
 */
export function splitSignals(signals: readonly string[]): { other: string[]; facts: number } {
  const other = signals.filter((s) => !s.startsWith("fact:"));
  return { other, facts: signals.length - other.length };
}

/** "https://maintouch.com/pricing?x" → "maintouch.com/pricing"; the root keeps its host ("maintouch.com"). */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return `${u.host}${path}`;
  } catch {
    return url;
  }
}

/** A hunk's section label: the intro section has no heading of its own. */
export function sectionLabel(hunk: Pick<HunkView, "sectionHeading" | "anchor">): string {
  if (hunk.sectionHeading.trim()) return hunk.sectionHeading;
  return hunk.anchor === "__intro" ? "Page introduction" : "Untitled section";
}

/* ------------------------------------------------------------------ */
/* Queue filters                                                       */
/* ------------------------------------------------------------------ */

export const QUEUE_FILTERS = ["awaiting_approval", "published", "rejected", "all"] as const;
export type QueueFilter = (typeof QUEUE_FILTERS)[number];

export const QUEUE_FILTER_LABELS: Record<QueueFilter, string> = {
  awaiting_approval: "Awaiting",
  published: "Published",
  rejected: "Rejected",
  all: "All",
};

/** Run states a filter lists; `published` includes runs still publishing so a publish never drops out of view. */
export function filterStates(filter: QueueFilter): RunState[] | undefined {
  if (filter === "awaiting_approval") return ["awaiting_approval"];
  if (filter === "published") return ["publishing", "published"];
  if (filter === "rejected") return ["rejected"];
  return undefined;
}

export function parseFilter(raw: string | undefined): QueueFilter {
  return (QUEUE_FILTERS as readonly string[]).includes(raw ?? "") ? (raw as QueueFilter) : "awaiting_approval";
}

/** Count per filter from the workspace's runs-by-state (null when unknown). */
export function filterCount(filter: QueueFilter, byState: Partial<Record<RunState, number>> | undefined, total: number | undefined): number | null {
  if (!byState) return null;
  if (filter === "all") return total ?? null;
  return (filterStates(filter) ?? []).reduce((n, s) => n + (byState[s] ?? 0), 0);
}

/** "3 clean · 1 blocked" from the shared gate (awaiting runs only; null otherwise). */
export function gateBadge(item: Pick<RunListItem, "hunks">): { clean: number; blocked: number } | null {
  const eligible = item.hunks.approvalEligible;
  if (eligible === null) return null;
  return { clean: eligible, blocked: Math.max(0, item.hunks.total - eligible) };
}

/* ------------------------------------------------------------------ */
/* Invariant checklist                                                 */
/* ------------------------------------------------------------------ */

const LIVE_PREFIX = "invariants failed: ";

/** Invariant ids the live gate re-check failed for a hunk, read from its eligibility reasons. */
export function liveInvariantFailures(reasons: readonly string[]): string[] {
  const r = reasons.find((x) => x.startsWith(LIVE_PREFIX));
  return r
    ? r
        .slice(LIVE_PREFIX.length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

export interface InvariantRow {
  id: InvariantId;
  label: string;
  passed: boolean;
  /** Why it failed (empty when it passed). */
  detail: string;
  /** Failed only in the live gate re-check (it passed when the run was drafted). */
  liveOnly: boolean;
}

/**
 * The six invariants for one hunk. A check fails when the drafting-time report blames this hunk, the hunk's stored
 * violations list it, or the live gate re-check (same function as bulk approve) fails it now.
 */
export function invariantChecklist(
  hunk: Pick<HunkView, "hunkIndex" | "invariantViolations" | "approvalEligibility">,
  report: InvariantReport | null,
): InvariantRow[] {
  const live = new Set(liveInvariantFailures(hunk.approvalEligibility.reasons));
  const stored = new Set(hunk.invariantViolations);
  return INVARIANT_IDS.map((id) => {
    const check = report?.checks.find((c) => c.id === id);
    const reportFailed = check ? !check.passed && check.offendingHunks.includes(hunk.hunkIndex) : false;
    const draftFailed = reportFailed || stored.has(id);
    const passed = !draftFailed && !live.has(id);
    let detail = "";
    if (!passed) {
      detail =
        check && !check.passed
          ? check.details
          : draftFailed
            ? "Failed when the run was drafted."
            : "Fails the live re-check against the current brand profile.";
    }
    return { id, label: INVARIANT_LABELS[id], passed, detail, liveOnly: !passed && !draftFailed };
  });
}

/* ------------------------------------------------------------------ */
/* Publications                                                        */
/* ------------------------------------------------------------------ */

export interface PublicationRefs {
  mode: string | null;
  branch: string | null;
  commitSha: string | null;
  mergeSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  deliveryId: string | null;
  revertSha: string | null;
  rollbackDeliveryId: string | null;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * Adapter references from a publication's `payload` (publish service: `{ mode, details, rollback }`; github local:
 * branch/commitSha/mergeSha, github remote: prNumber/prUrl, webhook: deliveryId).
 */
export function publicationRefs(pub: Pick<Publication, "payload">): PublicationRefs {
  const payload = rec(pub.payload);
  const details = rec(payload.details);
  const rollback = rec(payload.rollback);
  return {
    mode: str(payload.mode),
    branch: str(details.branch),
    commitSha: str(details.commitSha),
    mergeSha: str(details.mergeSha),
    prNumber: typeof details.prNumber === "number" ? details.prNumber : null,
    prUrl: str(details.prUrl),
    deliveryId: str(details.deliveryId),
    revertSha: str(rollback.revertSha),
    rollbackDeliveryId: str(rollback.deliveryId),
  };
}

/* ------------------------------------------------------------------ */
/* Live refetch                                                        */
/* ------------------------------------------------------------------ */

/** Collapse bursts (bulk approve emits one event per hunk) into one call after `ms` of quiet. */
export function coalesce(fn: () => void, ms = 150): { (): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  };
  run.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return run;
}
