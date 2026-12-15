/**
 * Pure helpers for the Approval Inbox: labels, queue ranking and grouping, the run gate, the "why this page" line and
 * publication refs. Everything here reads API fields as they are (see docs/m2-api.md); nothing is invented.
 */
import {
  INVARIANT_IDS,
  type ChangeType,
  type ClaimStatus,
  type InvariantId,
  type InvariantReport,
  type PriorityBreakdown,
  type RejectionReason,
  type RunState,
} from "@maintouch/shared";
import type { HunkView, Publication, RunDetail, RunListItem } from "$lib/api";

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

/** The same invariants, phrased as what went wrong. */
export const INVARIANT_FAILS: Record<InvariantId, string> = {
  internal_links_preserved: "Drops an internal link",
  url_canonical_unchanged: "Changes the URL or canonical",
  locked_content_untouched: "Changes locked content",
  diff_budget: "Goes over the diff budget",
  banned_claims: "Uses a banned claim",
  structure_and_anchor_match: "Breaks the section structure",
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

/** Claim status → pixel tone (filled ok, hollow review, filled bad). */
export const CLAIM_TONE: Record<ClaimStatus, "ok" | "review" | "bad"> = {
  verified: "ok",
  needs_review: "review",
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

const lower = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** "a", "a and b", "a, b and c". */
export function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * One approval-gate reason (apps/api/src/feedback/eligibility.ts) in words: which invariant, how many ungrounded
 * claims, what the judge said. Unknown reasons pass through capitalised.
 */
export function reasonText(reason: string): string {
  const inv = liveInvariantFailures([reason]);
  if (inv.length) {
    return andList(inv.map((id, i) => (i === 0 ? INVARIANT_FAILS[id as InvariantId] ?? id : lower(INVARIANT_FAILS[id as InvariantId] ?? id))));
  }
  const review = /^(\d+) claim\(s\) need review/.exec(reason);
  if (review) return Number(review[1]) === 1 ? "1 claim needs review" : `${review[1]} claims need review`;
  if (reason.startsWith('judge verdict "revise"')) return "Revision requested";
  const ug = /^(\d+) ungrounded claim\(s\)/.exec(reason);
  if (ug) return Number(ug[1]) === 1 ? "1 ungrounded claim" : `${ug[1]} ungrounded claims`;
  const judge = /^judge verdict "reject"(?: \((\w+)\))?/.exec(reason);
  if (judge) {
    const code = judge[1] as RejectionReason | undefined;
    return code && code in REJECTION_LABELS ? `The judge rejected it: ${lower(REJECTION_LABELS[code])}` : "The judge rejected it";
  }
  if (reason === "no judge verdict for this hunk") return "No judge verdict";
  if (reason.startsWith("hunk is rejected")) return "Rejected";
  return sentence(reason);
}

/** One eval gate reason ("overall judge score 3.17 < 3.5", "surgical_scope scored 2 < 3") in words. */
export function evalReasonText(reason: string): string {
  const overall = /^overall judge score ([\d.]+) < ([\d.]+)$/.exec(reason);
  if (overall) return `judge score ${Number(overall[1]).toFixed(2)} of 5, needs ${overall[2]}`;
  const dim = /^(\w+) scored ([\d.]+) < ([\d.]+)$/.exec(reason);
  if (dim) return `${dim[1]!.replace(/_/g, " ")} ${dim[2]} of 5, needs ${dim[3]}`;
  const inv = /^deterministic invariants failed: (.+)$/.exec(reason);
  if (inv) return lower(andList(inv[1]!.split(",").map((s) => INVARIANT_FAILS[s.trim() as InvariantId] ?? s.trim())));
  const review = /^(\d+) claim\(s\) need review/.exec(reason);
  if (review) return Number(review[1]) === 1 ? "1 claim needs review" : `${review[1]} claims need review`;
  if (reason.startsWith('judge verdict "revise"')) return "Revision requested";
  const ug = /^(\d+) ungrounded claim\(s\)$/.exec(reason);
  if (ug) return Number(ug[1]) === 1 ? "1 ungrounded claim" : `${ug[1]} ungrounded claims`;
  return lower(reason);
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

/** "Profound AEO: Capabilities & Limits | Maintouch" → "Profound AEO: Capabilities & Limits" (the site suffix). */
export function displayTitle(title: string): string {
  const t = title.replace(/\s+\|\s+[^|]{1,40}$/, "").trim();
  return t || title;
}

/** "Priority 0.31 of 1": the queue's rank, never a bare number. */
export function priorityLabel(score: number | null): string {
  return score === null ? "No priority score" : `Priority ${score.toFixed(2)} of 1`;
}

/** Compact age for queue rows: "now", "12m", "5h", "3d", else "Nov 3". */
export function age(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const mins = Math.floor((now.getTime() - t) / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/* ------------------------------------------------------------------ */
/* Queue filters, ranking and grouping                                 */
/* ------------------------------------------------------------------ */

export const RUN_PAGE_SIZE = 50;
export function queueOffset(value: string | undefined) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 && n % RUN_PAGE_SIZE === 0 ? n : 0;
}

export const QUEUE_FILTERS = ["awaiting_approval", "published", "rejected", "no_changes", "failed", "all"] as const;
export type QueueFilter = (typeof QUEUE_FILTERS)[number];

export const QUEUE_FILTER_LABELS: Record<QueueFilter, string> = {
  awaiting_approval: "Awaiting",
  published: "Delivery",
  rejected: "Rejected",
  no_changes: "No edits",
  failed: "Failed",
  all: "All",
};

/** Run states a filter lists; `published` includes runs still publishing so a publish never drops out of view. */
export function filterStates(filter: QueueFilter): RunState[] | undefined {
  if (filter === "awaiting_approval") return ["awaiting_approval"];
  if (filter === "published") return ["publishing", "published"];
  if (filter === "rejected") return ["rejected"];
  if (filter === "no_changes" || filter === "failed") return [filter];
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

/** Edits the gate blocks right now (rejected edits are decided, so they don't count). 0 outside awaiting_approval. */
export function blockedEdits(item: Pick<RunListItem, "hunks">): number {
  const eligible = item.hunks.approvalEligible;
  if (eligible === null) return 0;
  return Math.max(0, item.hunks.total - item.hunks.rejected - eligible);
}

export const QUEUE_GROUPS = ["ready", "look", "blocked"] as const;
export type QueueGroup = (typeof QUEUE_GROUPS)[number];

export const QUEUE_GROUP_LABELS: Record<QueueGroup, string> = {
  ready: "Ready to approve",
  look: "Needs a look",
  blocked: "Review individually",
};

type QueueItem = Pick<RunListItem, "id" | "state" | "hunks" | "claims" | "eval" | "priorityScore" | "createdAt">;

/**
 * Where an awaiting run sits in the queue: Blocked when the gate blocks any undecided edit, Needs a look when a claim
 * needs review or the eval missed its bar, else Ready to approve (every claim verified, gate passed).
 */
export function queueGroup(item: Pick<QueueItem, "hunks" | "claims" | "eval">): QueueGroup {
  if (blockedEdits(item) > 0) return "blocked";
  if (item.hunks.total === 0 || item.claims.needs_review > 0 || item.claims.ungrounded > 0 || (item.eval && !item.eval.passed)) return "look";
  return "ready";
}

/** Awaiting runs rank by what they're worth (priority, then newest); other filters keep the API's newest-first order. */
export function rankRuns<T extends QueueItem>(items: readonly T[], filter: QueueFilter): T[] {
  if (filter !== "awaiting_approval") return [...items];
  return [...items].sort((a, b) => (b.priorityScore ?? -1) - (a.priorityScore ?? -1) || b.createdAt.localeCompare(a.createdAt));
}

export interface QueueOrder {
  /** Run ids in display order (within their group). */
  order: string[];
  /** Group per run id (awaiting filter only), frozen until the user acts. */
  groups: Record<string, QueueGroup>;
  /** Runs that arrived over SSE and wait behind the "N new runs" control. */
  held: string[];
}

export const EMPTY_ORDER: QueueOrder = { order: [], groups: {}, held: [] };

/**
 * Reconcile the displayed queue with a fresh list (research-skills.md R8: background data never moves what the user
 * is about to click).
 *   - "reset" (first load, filter change, "show new runs"): rank and group everything.
 *   - "live" (an SSE refetch): keep order and groups, drop runs that left, hold new ones back.
 *   - "own" (after the user's own decision): like live, but regroup, since the user caused the change.
 */
export function reconcileQueue(prev: QueueOrder, items: readonly QueueItem[], mode: "reset" | "live" | "own", filter: QueueFilter): QueueOrder {
  const grouped = filter === "awaiting_approval";
  const groupOf = (list: readonly QueueItem[]) => (grouped ? Object.fromEntries(list.map((i) => [i.id, queueGroup(i)])) : {});
  if (mode === "reset" || prev.order.length === 0) {
    return { order: rankRuns(items, filter).map((i) => i.id), groups: groupOf(items), held: [] };
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  const order = prev.order.filter((id) => byId.has(id));
  const known = new Set(order);
  const held = rankRuns(
    items.filter((i) => !known.has(i.id)),
    filter,
  ).map((i) => i.id);
  const kept = order.map((id) => byId.get(id)!);
  const groups =
    mode === "own" || !grouped ? groupOf(kept) : Object.fromEntries(kept.map((i) => [i.id, prev.groups[i.id] ?? queueGroup(i)]));
  return { order, groups, held };
}

const beforeReview: Partial<Record<RunState, string>> = {
  queued: "The refresh couldn’t start",
  crawling: "The page check failed",
  prioritizing: "Page prioritization failed",
  drafting: "The draft couldn’t be completed",
  verifying_claims: "Claim verification failed",
  evaluating: "Draft evaluation failed",
};

/** A failed run can include a remote write. Only offer another assessment for known earlier failures. */
export function failureGuidance({ run, steps, publications, hunks }: Pick<RunDetail, "run" | "steps" | "publications" | "hunks">) {
  const delivery = !!run.publishAdapter || publications.length > 0 ||
    steps.some(s => s.step === "publishing" || s.step === "published");
  const last = steps.at(-1);
  const title = !delivery && !run.reviewedAt && last?.status === "failed"
    && steps.every(s => !!beforeReview[s.step] && s.status !== "running")
    && hunks.every(h => h.reviewStatus === "pending") ? beforeReview[last.step] : null;
  return {
    delivery, beforeReview: !!title,
    title: delivery ? "Delivery needs a check" : title ?? "Refresh failed",
  };
}

/** The decision load of a queue row, in words. */
export function decisionLoad(item: Pick<RunListItem, "delivery" | "state" | "hunks" | "reviewNote" | "error">): string {
  const h = item.hunks;
  const edits = h.total === 1 ? "1 edit" : `${h.total} edits`;
  if (item.state === "no_changes") return "No edit proposed";
  if (item.state === "failed") return "Failed · Check the last attempt";
  if (h.total === 0) return "No edits proposed";
  if (item.state === "awaiting_approval") {
    const decided = h.approved + h.rejected;
    const blocked = blockedEdits(item);
    const head = decided > 0 ? `${decided} of ${edits} decided` : edits;
    if (decided === h.total) return `All ${edits} decided`;
    if (blocked > 0) return `${head}, ${blocked} ${blocked === 1 ? "needs" : "need"} review`;
    return decided > 0 ? head : `${edits}, all can ship`;
  }
  if (item.state === "published" || item.state === "publishing") {
    if (item.delivery) return publicationLabel(item.delivery);
    return item.state === "publishing" ? `${h.approved} of ${edits} publishing` : "Delivery recorded";
  }
  if (item.state === "rejected") return item.reviewNote ? `Rejected: ${item.reviewNote}` : `Rejected, ${edits}`;
  return `${sentence(item.state.replace(/_/g, " "))}, ${edits}`;
}

/* ------------------------------------------------------------------ */
/* Why this page                                                       */
/* ------------------------------------------------------------------ */

type Signal = { value: number; text: string };

/**
 * One line on why the page was picked, from the priority breakdown: the two strongest signals in words with units,
 * e.g. "4 queries sit in striking distance (positions 10.7 to 16.2) and Maintouch is missing from AI answers for 3
 * prompts". Null when nothing was recorded.
 */
export function whyLine(b: PriorityBreakdown | null, brand = "the brand"): string | null {
  if (!b) return null;
  const signals: Signal[] = [];
  if (b.strikingQueries.length) {
    const pos = b.strikingQueries.map((q) => q.position);
    const lo = Math.min(...pos).toFixed(1);
    const hi = Math.max(...pos).toFixed(1);
    const n = b.strikingQueries.length;
    signals.push({
      value: b.strikingDistance,
      text: `${n === 1 ? "1 query sits" : `${n} queries sit`} in striking distance (${lo === hi ? `position ${lo}` : `positions ${lo} to ${hi}`})`,
    });
  }
  if (b.matchedAeoPrompts.length) {
    const missing = b.matchedAeoPrompts.filter((p) => p.mentionRate === 0).length;
    const n = b.matchedAeoPrompts.length;
    signals.push({
      value: b.aeoGap,
      text:
        missing > 0
          ? `${brand} is missing from AI answers for ${missing === 1 ? "1 prompt" : `${missing} prompts`}`
          : `${brand} is rarely named in AI answers for ${n === 1 ? "1 prompt" : `${n} prompts`}`,
    });
  }
  if (b.gscDecay >= 0.3) signals.push({ value: b.gscDecay, text: b.declineMetric === "adjusted_ctr" ? "position-adjusted click-through rate is declining" : b.declineMetric === "clicks" ? "search clicks are declining" : "search performance is declining" });
  if (b.staleness >= 0.3) signals.push({ value: b.staleness, text: `the content is stale (staleness ${b.staleness.toFixed(2)} of 1)` });
  const top = signals.sort((a, c) => c.value - a.value).slice(0, 2);
  if (!top.length) return null;
  return sentence(andList(top.map((s) => s.text)));
}

/* ------------------------------------------------------------------ */
/* Run gate                                                            */
/* ------------------------------------------------------------------ */

export type GateTone = "bad" | "review" | "ok";

/** A gate line: parts, each optionally naming the edits (1-based positions) it's about. */
export interface GateRow {
  key: string;
  tone: GateTone;
  parts: { text: string; edits: number[] }[];
}

export interface GateSummary {
  rows: GateRow[];
  /** Checks that pass, folded into one line. */
  passed: string[];
  /** Edits not rejected. */
  open: number;
  /** Open edits the gate clears. */
  canShip: number;
  claims: { verified: number; needs_review: number; ungrounded: number };
}

type GateHunk = Pick<HunkView, "id" | "reviewStatus" | "approvalEligibility" | "claimSummary" | "judgeVerdict" | "section">;

/**
 * The run's gate, blockers first (research-products.md "premium #6"): page-level problems, then each failing
 * invariant, judge rejections, ungrounded claims and edits that no longer apply, each naming its edits; then claims
 * needing review, revise verdicts and the eval bar. What passes folds into `passed`.
 */
export function runGate(input: {
  hunks: readonly GateHunk[];
  page: { snapshotChangedSinceRun: boolean; locked: boolean };
  approvalError: string | null;
  evaluation: { passed: boolean; overallScore: number; gateReasons: string[] } | null;
}): GateSummary {
  const open = input.hunks.map((h, i) => ({ h, n: i + 1 })).filter(({ h }) => h.reviewStatus !== "rejected");
  const rows: GateRow[] = [];
  const passed: string[] = [];
  const editsWhere = (pred: (h: GateHunk) => boolean) => open.filter(({ h }) => pred(h)).map(({ n }) => n);

  if (input.approvalError) rows.push({ key: "approval-error", tone: "bad", parts: [{ text: `The gate re-check could not run (${input.approvalError}), so every edit reads as blocked`, edits: [] }] });
  if (input.page.snapshotChangedSinceRun) {
    rows.push({ key: "stale", tone: "bad", parts: [{ text: "The saved page no longer matches this draft. Close the outdated draft to review the latest version", edits: [] }] });
    return { rows, passed: [], open: open.length, canShip: 0, claims: { verified: 0, needs_review: 0, ungrounded: 0 } };
  }
  if (input.page.locked) rows.push({ key: "locked", tone: "bad", parts: [{ text: "This page is locked. Changes need an owner's sign-off", edits: [] }] });

  for (const id of INVARIANT_IDS) {
    const edits = editsWhere((h) => liveInvariantFailures(h.approvalEligibility.reasons).includes(id));
    if (edits.length) rows.push({ key: `inv-${id}`, tone: "bad", parts: [{ text: `${INVARIANT_FAILS[id]} in`, edits }] });
    else passed.push(INVARIANT_LABELS[id]);
  }

  const rejects = open.filter(({ h }) => h.approvalEligibility.reasons.some((r) => r.startsWith('judge verdict "reject"')));
  if (rejects.length) {
    const code = rejects.length === 1 ? rejects[0]!.h.judgeVerdict?.reasonCode : null;
    rows.push({
      key: "judge-reject",
      tone: "bad",
      parts: [{ text: "The judge rejected", edits: rejects.map(({ n }) => n) }, ...(code ? [{ text: lower(REJECTION_LABELS[code]), edits: [] }] : [])],
    });
  }
  const noVerdict = editsWhere((h) => h.approvalEligibility.reasons.includes("no judge verdict for this hunk"));
  if (noVerdict.length) rows.push({ key: "no-verdict", tone: "bad", parts: [{ text: "No current judge verdict for", edits: noVerdict }] });
  if (!rejects.length && !noVerdict.length) passed.push("No judge rejections");

  const stale = editsWhere((h) => h.section.applyError !== null);
  if (stale.length) rows.push({ key: "apply", tone: "bad", parts: [{ text: "No longer applies to the stored page:", edits: stale }] });

  const claims = { verified: 0, needs_review: 0, ungrounded: 0 };
  for (const { h } of open) {
    claims.verified += h.claimSummary.verified;
    claims.needs_review += h.claimSummary.needs_review;
    claims.ungrounded += h.claimSummary.ungrounded;
  }
  const totalClaims = claims.verified + claims.needs_review + claims.ungrounded;
  if (totalClaims > 0) {
    const parts: GateRow["parts"] = [{ text: `${claims.verified} of ${totalClaims} claims verified`, edits: [] }];
    if (claims.ungrounded) parts.push({ text: `${claims.ungrounded} ungrounded in`, edits: editsWhere((h) => h.claimSummary.ungrounded > 0) });
    if (claims.needs_review)
      parts.push({ text: `${claims.needs_review} ${claims.needs_review === 1 ? "needs" : "need"} review in`, edits: editsWhere((h) => h.claimSummary.needs_review > 0) });
    rows.push({ key: "claims", tone: claims.ungrounded ? "bad" : claims.needs_review ? "review" : "ok", parts });
  }

  const revise = editsWhere((h) => h.approvalEligibility.warnings.includes("judge_revise"));
  if (revise.length) rows.push({ key: "judge-revise", tone: "review", parts: [{ text: "The judge asked for a revision on", edits: revise }] });

  const ev = input.evaluation;
  if (ev && ev.passed) passed.push(`Eval passed, judge score ${ev.overallScore.toFixed(2)} of 5`);
  else if (ev) {
    const reasons = ev.gateReasons.filter((r) => !/^deterministic invariants failed|ungrounded claim/.test(r));
    rows.push({ key: "eval", tone: "review", parts: [{ text: `Eval below the bar: ${(reasons.length ? reasons : ev.gateReasons).map(evalReasonText).join("; ")}`, edits: [] }] });
  } else rows.push({ key: "eval", tone: "review", parts: [{ text: "This run has no eval yet", edits: [] }] });

  const rank: Record<GateTone, number> = { bad: 0, review: 1, ok: 2 };
  rows.sort((a, b) => rank[a.tone] - rank[b.tone]);
  const canShip = open.filter(({ h }) => h.approvalEligibility.eligible).length;
  return { rows, passed, open: open.length, canShip, claims };
}

/** Index of the next undecided ("pending") edit after `from`, wrapping around; null when none is left. */
export function nextUndecided(statuses: readonly string[], from: number): number | null {
  const n = statuses.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step) % n;
    if (statuses[i] === "pending" || statuses[i] === "edited") return i;
  }
  return null;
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
/** The worker's terminal state records a completed adapter action, not a deployment check. */
export function publicationLabel(pub: Pick<Publication, "payload" | "adapterType" | "status">): string {
  if (pub.status === "failed") return "Delivery failed";
  if (pub.status === "pending") return "Sending…";
  const payload = rec(pub.payload);
  if (pub.status === "rolled_back") {
    const action = rec(payload.rollback).action;
    if (action === "revert_pr") return "Revert PR requested";
    if (action === "closed_unmerged_pr") return "Unmerged PR closed";
    if (pub.adapterType === "webhook") return "Rollback delivery accepted";
    return payload.mode === "local" ? "Rolled back locally" : "Rollback recorded";
  }
  if (pub.adapterType === "webhook") return "Delivery accepted";
  if (payload.mode === "remote") return "Pull request recorded";
  if (payload.mode === "local") return "Saved locally";
  return "Delivery recorded";
}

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
