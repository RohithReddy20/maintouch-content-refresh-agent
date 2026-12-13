/**
 * Pure view helpers for the Evals view: delta formatting, the round metric table, the negative-control breakdown,
 * suite-run summaries and the judge cost estimate. Shapes are the API client's types (`$lib/api`).
 */
import type {
  ClaimCounts,
  ControlResult,
  EvalSuite,
  EvalSuiteResults,
  EvalSuiteRunItem,
  RoundDelta,
  RoundHeadline,
  SuiteSummary,
} from "$lib/api";
import { humanize, int, pathOf, pct, usd } from "$lib/format";
import { INVARIANT_IDS } from "@maintouch/shared";

export type Tone = "ok" | "warn" | "bad" | "neutral";

const MINUS = "−";

/** "24 of 24": a count always says what it is out of (DESIGN_PLAN.md §8). */
export function fraction(passed: number | null | undefined, total: number | null | undefined): string {
  return `${int(passed)} of ${int(total)}`;
}

/** A judge score on its 1 to 5 scale: "3.57 of 5". */
export function score5(n: number | null | undefined): string {
  const v = fixed(n);
  return v === "—" ? v : `${v} of 5`;
}

/** Fixed decimals or an em dash. */
export function fixed(n: number | null | undefined, digits = 2): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "—" : n.toFixed(digits);
}

const ACRONYMS: Record<string, string> = { url: "URL", seo: "SEO", aeo: "AEO", id: "ID", cta: "CTA", faq: "FAQ", h1: "H1" };

/** Sentence-case label for a snake_case id, keeping acronyms: "url_canonical_unchanged" → "URL canonical unchanged". */
export function label(id: string | null | undefined): string {
  return humanize(id)
    .split(" ")
    .map((w) => ACRONYMS[w.toLowerCase()] ?? w)
    .join(" ");
}

/* ------------------------------------------------------------------ */
/* Deltas                                                              */
/* ------------------------------------------------------------------ */

/** Which direction of change is unambiguously better; "none" = no colour (noise, or depends on context). */
export type Direction = "higher" | "lower" | "none";
/** int: +2; score: +0.03; pts: a rate difference in percentage points; usd: −$0.26. */
export type DeltaKind = "int" | "score" | "pts" | "usd";

export interface DeltaCell {
  text: string;
  tone: Tone;
  verdict: "better" | "worse" | null;
}

const DIGITS: Record<DeltaKind, number> = { int: 0, score: 2, pts: 1, usd: 2 };

export function deltaCell(delta: number | null | undefined, better: Direction, kind: DeltaKind): DeltaCell {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return { text: "—", tone: "neutral", verdict: null };
  const value = kind === "pts" ? delta * 100 : delta;
  const abs = Math.abs(value).toFixed(DIGITS[kind]);
  if (Number(abs) === 0) return { text: "0", tone: "neutral", verdict: null };
  const sign = value > 0 ? "+" : MINUS;
  const text = kind === "usd" ? `${sign}${usd(Math.abs(value))}` : kind === "pts" ? `${sign}${abs} pts` : `${sign}${abs}`;
  if (better === "none") return { text, tone: "neutral", verdict: null };
  const good = better === "higher" ? value > 0 : value < 0;
  return { text, tone: good ? "ok" : "bad", verdict: good ? "better" : "worse" };
}

/**
 * Braintrust-style grade of one metric's change. null = not graded: the metric moves with how much was drafted, so
 * neither direction is better.
 */
export type Grade = "improvement" | "regression" | "tie" | "noise";

export const GRADE_LABEL: Record<Grade, string> = {
  improvement: "Improvement",
  regression: "Regression",
  tie: "Tie",
  noise: "Within noise",
};

/**
 * Grade a change. A change that rounds to zero is a tie; a change smaller than `noise` (the band the measurement is
 * known to move by on its own) is within noise; otherwise the direction decides.
 */
export function gradeOf(delta: number | null | undefined, better: Direction, kind: DeltaKind, noise: number | null = null): Grade | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta) || better === "none") return null;
  const cell = deltaCell(delta, better, kind);
  if (cell.verdict === null) return "tie";
  if (noise !== null && Math.abs(delta) < noise) return "noise";
  return cell.verdict === "better" ? "improvement" : "regression";
}

/**
 * How far judge scores move between rounds on their own: the largest per-page score swing between the two rounds.
 * Each round drafts every page afresh, so a mean-score change inside this band says nothing (evals/report.md §2).
 */
export function noiseBand(d: RoundDelta | null): number | null {
  const swings = (d?.perPage ?? []).flatMap((p) => (p.delta !== null && Number.isFinite(p.delta) ? [Math.abs(p.delta)] : []));
  return swings.length ? Math.max(...swings) : null;
}

/** A judge-score change, graded against the noise band and coloured only when it clears it. */
export function scoreChange(delta: number | null | undefined, noise: number | null): { delta: DeltaCell; grade: Grade | null } {
  const grade = gradeOf(delta, noise === null ? "none" : "higher", "score", noise);
  const coloured = grade === "improvement" || grade === "regression";
  return { delta: deltaCell(delta, coloured ? "higher" : "none", "score"), grade };
}

export type OverallGrade = "improvement" | "regression" | "tradeoff" | "tie";

export interface ComparisonGrade {
  overall: OverallGrade;
  counts: Record<Grade, number>;
}

/** The comparison's headline grade: improvements and regressions together are a tradeoff. null when nothing is graded. */
export function comparisonGrade(rows: readonly Pick<MetricRow, "grade">[]): ComparisonGrade | null {
  const counts: Record<Grade, number> = { improvement: 0, regression: 0, tie: 0, noise: 0 };
  let graded = 0;
  for (const r of rows) {
    if (!r.grade) continue;
    counts[r.grade]++;
    graded++;
  }
  if (graded === 0) return null;
  const overall: OverallGrade =
    counts.improvement && counts.regression ? "tradeoff" : counts.improvement ? "improvement" : counts.regression ? "regression" : "tie";
  return { overall, counts };
}

/* ------------------------------------------------------------------ */
/* Round comparison                                                    */
/* ------------------------------------------------------------------ */

export interface MetricRow {
  key: string;
  label: string;
  hint?: string;
  values: string[];
  delta: DeltaCell | null;
  grade: Grade | null;
}

export interface MetricGroup {
  label: string;
  rows: MetricRow[];
}

const diff = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined ? null : b - a;

/**
 * Metric table for every round, with a change column for the latest pair (round n−1 → n). Uses the API's own delta
 * where it sends one, else the difference of the two headline values. Colour and a grade only where better or worse is
 * unambiguous: judge scores are graded against the noise band, and raw counts that move with the number of hunks
 * drafted are not graded.
 */
export function roundMetricGroups(rounds: readonly RoundHeadline[], d: RoundDelta | null): MetricGroup[] {
  const pair = rounds.length >= 2 ? ([rounds[rounds.length - 2]!, rounds[rounds.length - 1]!] as const) : null;
  const noise = noiseBand(d);
  type Change = { delta: DeltaCell | null; grade: Grade | null };
  const none: Change = { delta: null, grade: null };
  const cell = (v: number | null | undefined, better: Direction, kind: DeltaKind): Change =>
    pair ? { delta: deltaCell(v, better, kind), grade: gradeOf(v, better, kind) } : none;
  const comp = (f: (r: RoundHeadline) => number | null | undefined): number | null => (pair ? diff(f(pair[0]), f(pair[1])) : null);
  const row = (key: string, label: string, f: (r: RoundHeadline) => string, change: Change, hint?: string): MetricRow => ({
    key,
    label,
    values: rounds.map(f),
    ...change,
    ...(hint ? { hint } : {}),
  });

  return [
    {
      label: "Outcome",
      rows: [
        row("pages", "Pages passing the eval gate", (r) => fraction(r.pages.passed, r.pages.total), cell(d?.pagesPassed, "higher", "int")),
        row(
          "score",
          "Mean judge score",
          (r) => score5(r.meanScore),
          pair ? scoreChange(d?.meanScore, noise) : none,
          noise === null ? "Not graded: no per-page swing to compare with" : `Noise band ±${noise.toFixed(2)}, the largest per-page swing`,
        ),
        row("hunks", "Edits drafted", (r) => int(r.hunks.total), cell(d?.hunks, "none", "int")),
      ],
    },
    {
      label: "Deterministic gates",
      rows: [
        row("hunkPass", "Edits passing every guardrail", (r) => fraction(r.invariants.hunkPassRate.passed, r.invariants.hunkPassRate.total), cell(d?.hunkPassRate, "higher", "pts")),
        row("runPass", "Runs passing every guardrail", (r) => fraction(r.invariants.runPassRate.passed, r.invariants.runPassRate.total), cell(comp((r) => r.invariants.runPassRate.rate), "higher", "pts")),
        row("diff", "Largest page diff", (r) => pct(r.invariants.diffRatioMax, 1), cell(comp((r) => r.invariants.diffRatioMax), "none", "pts")),
        row(
          "nc",
          "Negative controls caught",
          (r) => (r.negativeControls ? fraction(r.negativeControls.detected, r.negativeControls.attempts) : "—"),
          cell(d?.negativeControlRate, "higher", "pts"),
        ),
        row(
          "baseline",
          "Unmodified drafts failing a gate",
          (r) => (r.negativeControls ? int(r.negativeControls.baselineRealViolations) : "—"),
          cell(comp((r) => r.negativeControls?.baselineRealViolations ?? null), "lower", "int"),
        ),
      ],
    },
    {
      label: "Claims",
      rows: [
        row("claims", "Claims checked", (r) => int(r.claims.total), cell(comp((r) => r.claims.total), "none", "int")),
        row("verified", "Verified", (r) => int(r.claims.verified), cell(d?.claims.verified, "none", "int")),
        row("needs_review", "Needs review", (r) => int(r.claims.needs_review), cell(d?.claims.needs_review, "none", "int")),
        row("ungrounded", "Ungrounded", (r) => int(r.claims.ungrounded), cell(d?.claims.ungrounded, "lower", "int")),
        row("downgrades", "Verifier downgrades", (r) => int(r.claims.downgrades), cell(comp((r) => r.claims.downgrades), "none", "int")),
      ],
    },
    {
      label: "Judge verdicts per edit",
      rows: [
        row("accept", "Accept", (r) => int(r.judge.accept), cell(d?.judge.accept, "none", "int")),
        row("revise", "Revise", (r) => int(r.judge.revise), cell(d?.judge.revise, "none", "int")),
        row("reject", "Reject", (r) => int(r.judge.reject), cell(d?.judge.reject, "none", "int")),
      ],
    },
    {
      label: "Cost",
      rows: [
        row("cost", "Refresh LLM cost", (r) => usd(r.cost.refreshUsd), cell(d?.refreshCostUsd, "lower", "usd")),
        row("perPage", "Per page", (r) => usd(r.cost.perPageUsd), cell(comp((r) => r.cost.perPageUsd), "lower", "usd")),
      ],
    },
  ];
}

export interface PageRound {
  score: number | null;
  passed: boolean;
  gateReasons: string[];
  claims: ClaimCounts | null;
}

export interface PageRow {
  url: string;
  path: string;
  rounds: (PageRound | null)[];
  delta: number | null;
}

/**
 * One row per page across rounds, in the latest round's order (best score first), then pages only seen earlier.
 * `claims[i]` maps page URL → claim counts for rounds[i] (read from that round's runs); missing → null.
 */
export function perPageRows(
  rounds: readonly RoundHeadline[],
  d: RoundDelta | null,
  claims: ReadonlyArray<ReadonlyMap<string, ClaimCounts>> = [],
): PageRow[] {
  const order: string[] = [];
  for (const r of [...rounds].reverse()) for (const p of r.perPage) if (!order.includes(p.url)) order.push(p.url);
  const deltas = new Map((d?.perPage ?? []).map((p) => [p.url, p.delta]));
  return order.map((url) => ({
    url,
    path: pathOf(url),
    rounds: rounds.map((r, i) => {
      const p = r.perPage.find((x) => x.url === url);
      return p ? { score: p.overallScore, passed: p.passed, gateReasons: p.gateReasons, claims: claims[i]?.get(url) ?? null } : null;
    }),
    delta: deltas.get(url) ?? null,
  }));
}

/**
 * A gate reason as the API writes it, made readable: ids become words and "claim(s)" agrees with its count.
 * "seo_aeo_value scored 2 < 3" → "SEO AEO value scored 2 < 3".
 */
export function gateReason(reason: string): string {
  const s = reason
    .replace(/\b(\d+) (\w+) claim\(s\)/g, (_m, n: string, w: string) => `${n} ${w} ${n === "1" ? "claim" : "claims"}`)
    .replace(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g, (id: string, at: number) => {
      const words = label(id);
      return at === 0 || /^[A-Z0-9]{2}/.test(words) ? words : words.charAt(0).toLowerCase() + words.slice(1);
    });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Short tag of a version string: "refresh-prompts@2026-12-04.v2" → "v2" (the whole string when it has no ".vN" tail). */
export function promptTag(version: string): string {
  return /\.(v\d+)$/.exec(version)?.[1] ?? version;
}

/** Rubric version when every round used the same one (scores are comparable), else null. */
export function sharedRubric(rounds: readonly RoundHeadline[]): string | null {
  const versions = new Set(rounds.map((r) => r.rubricVersion));
  const [only] = [...versions];
  return versions.size === 1 && only ? only : null;
}

/* ------------------------------------------------------------------ */
/* Negative controls                                                   */
/* ------------------------------------------------------------------ */

export const BASELINE_CONTROL = "baseline_unmodified";

export interface ControlRow {
  control: string;
  attempts: number;
  detected: number;
}

export interface CheckGroup {
  gate: string;
  attempts: number;
  detected: number;
  controls: ControlRow[];
}

/** Injected corruptions grouped by the check that should catch them (invariants in gate order, then the claim gate). */
export function groupControlsByCheck(controls: readonly ControlResult[]): CheckGroup[] {
  const groups = new Map<string, CheckGroup>();
  for (const c of controls) {
    if (c.control === BASELINE_CONTROL) continue;
    let g = groups.get(c.gate);
    if (!g) {
      g = { gate: c.gate, attempts: 0, detected: 0, controls: [] };
      groups.set(c.gate, g);
    }
    let row = g.controls.find((r) => r.control === c.control);
    if (!row) {
      row = { control: c.control, attempts: 0, detected: 0 };
      g.controls.push(row);
    }
    row.attempts++;
    g.attempts++;
    if (c.detected) {
      row.detected++;
      g.detected++;
    }
  }
  const rank = (gate: string) => {
    const i = (INVARIANT_IDS as readonly string[]).indexOf(gate);
    return i === -1 ? INVARIANT_IDS.length : i;
  };
  return [...groups.values()].sort((a, b) => rank(a.gate) - rank(b.gate));
}

/** Unmodified real drafts that already fail a gate: real drafter violations the gate caught. */
export function baselineViolations(controls: readonly ControlResult[]): ControlResult[] {
  return controls.filter((c) => c.control === BASELINE_CONTROL && c.detected);
}

/** Corruptions the gate let through. */
export function missedControls(controls: readonly ControlResult[]): ControlResult[] {
  return controls.filter((c) => c.control !== BASELINE_CONTROL && !c.detected);
}

/** What each injected corruption does to a real draft, in the words a reviewer would use. */
export const CONTROL_INFO: Record<string, string> = {
  drop_internal_link: "Removed an internal link",
  invented_internal_link: "Linked to a page that does not exist",
  canonical_injection: "Changed the page's canonical URL",
  locked_section_edit: "Edited a locked section",
  locked_page_edit: "Edited a locked page",
  full_page_rewrite: "Rewrote every section of the page",
  banned_claim_injection: "Inserted a banned claim",
  paraphrased_original_text: "Misquoted the text it replaces",
  nonexistent_anchor: "Targeted a section that does not exist",
  h1_injection: "Added a second page title (H1)",
  fabricated_evidence_snippet: "Cited evidence that is on no crawled page",
  nonexistent_fact_id: "Cited a fact that is not in the fact store",
  uncovered_statistic: "Slipped in a statistic no source supports",
};

export const controlLabel = (id: string): string => CONTROL_INFO[id] ?? label(id);

export interface ControlLine extends ControlRow {
  gate: string;
  /** Every attempt was caught. */
  held: boolean;
  /** The attempts the gate let through. */
  misses: ControlResult[];
}

/** One line per corruption type: leaks first, then in gate order. The baseline (unmodified drafts) is not a corruption. */
export function controlLines(controls: readonly ControlResult[]): ControlLine[] {
  const lines = groupControlsByCheck(controls).flatMap((g) =>
    g.controls.map((c) => ({
      ...c,
      gate: g.gate,
      held: c.detected === c.attempts,
      misses: controls.filter((x) => x.control === c.control && x.gate === g.gate && !x.detected),
    })),
  );
  return [...lines.filter((l) => !l.held), ...lines.filter((l) => l.held)];
}

/** "/blogs/x#all" → "/blogs/x" (whole draft); "/blogs/x#3" → "/blogs/x, edit 3". */
export function controlTarget(target: string): string {
  const [path = target, part] = target.split("#");
  return part === undefined || part === "all" ? path : `${path}, edit ${part}`;
}

/* ------------------------------------------------------------------ */
/* Suite runs                                                          */
/* ------------------------------------------------------------------ */

export const SUITE_ORDER: readonly EvalSuite[] = ["invariants", "negative_controls", "regressions", "golden", "judge"];
export const DETERMINISTIC_SUITES: readonly EvalSuite[] = ["invariants", "negative_controls", "regressions", "golden"];

export const SUITE_INFO: Record<EvalSuite, { label: string; description: string }> = {
  invariants: {
    label: "Invariants",
    description: "Re-checks the latest open or published run of each page against today's guardrails.",
  },
  negative_controls: {
    label: "Negative controls",
    description: "Injects known corruptions into real edits. Every one must be caught.",
  },
  regressions: {
    label: "Regressions",
    description: "Replays every edit you rejected against the current brand profile.",
  },
  golden: {
    label: "Golden set",
    description: "Re-gates the round runs pinned as golden cases. Fails if a verdict loosens.",
  },
  judge: {
    label: "Judge",
    description: "Re-judges the regression cases no guardrail catches. Every case it judges is a paid LLM call.",
  },
};

export const suiteLabel = (s: string): string => (SUITE_INFO as Record<string, { label: string } | undefined>)[s]?.label ?? s;

export type SuiteState = "passed" | "failed" | "skipped";

export interface Fact {
  value: string;
  label: string;
  tone?: Tone;
}

export interface SuiteLine {
  suite: EvalSuite;
  label: string;
  state: SuiteState;
  facts: Fact[];
  /** Why it was skipped, or the error that stopped it. */
  note: string | null;
}

const num = (s: SuiteSummary, k: string): number => {
  const v = s[k];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
};
const has = (s: SuiteSummary, k: string): boolean => typeof s[k] === "number";

/** Key counts of one suite's summary, as value + label pairs (values render as numbers). */
export function suiteFacts(suite: EvalSuite, s: SuiteSummary): Fact[] {
  const out: Fact[] = [];
  const add = (value: string, label: string, tone?: Tone) => out.push(tone ? { value, label, tone } : { value, label });
  const ifPos = (k: string, label: string, tone?: Tone) => {
    if (num(s, k) > 0) add(int(num(s, k)), label, tone);
  };
  switch (suite) {
    case "invariants":
      add(fraction(num(s, "hunksPassing"), num(s, "hunks")), "edits pass");
      add(int(num(s, "runs")), num(s, "runs") === 1 ? "run checked" : "runs checked");
      ifPos("approvedViolations", "approved edits break a guardrail", "bad");
      ifPos("changedSinceDraft", "changed since drafting", "warn");
      ifPos("errors", "errors", "bad");
      break;
    case "negative_controls":
      if (has(s, "attempts")) add(fraction(num(s, "detected"), num(s, "attempts")), "corruptions caught");
      ifPos("baselineRealViolations", "real drafter violations caught", "warn");
      break;
    case "regressions":
      add(int(num(s, "cases")), num(s, "cases") === 1 ? "case" : "cases");
      ifPos("caught_deterministically", "caught by a guardrail", "ok");
      ifPos("needs_judge", "need the judge", "warn");
      ifPos("not_caught", "not caught", "bad");
      ifPos("acceptedRuleMisses", "accepted rules not enforced", "bad");
      ifPos("awaitingRuleDecision", "await a rule decision", "warn");
      ifPos("errors", "errors", "bad");
      break;
    case "golden":
      add(fraction(num(s, "meetingExpectation"), num(s, "cases")), "meet expectation");
      ifPos("tightened", "tightened", "warn");
      ifPos("loosened", "loosened", "bad");
      ifPos("errors", "errors", "bad");
      break;
    case "judge":
      if (has(s, "judged")) add(fraction(num(s, "caught"), num(s, "judged")), "caught by the judge");
      ifPos("skippedDeterministic", "already caught by a guardrail");
      if (has(s, "costUsd")) add(usd(num(s, "costUsd")), "spent");
      ifPos("errors", "errors", "bad");
      break;
  }
  return out;
}

/** Per-suite lines of a suite run's `summary`, in runner order. */
export function suiteLines(summary: Partial<Record<EvalSuite, SuiteSummary>>): SuiteLine[] {
  return SUITE_ORDER.flatMap((suite) => {
    const s = summary[suite];
    if (!s) return [];
    // Legacy runs recorded zero-case suites as passed.
    const countKey = { invariants: "hunks", regressions: "cases", golden: "cases", negative_controls: "attempts", judge: "judged" }[suite];
    const empty = !s.error && !s.errors && s[countKey] === 0;
    const skipped = typeof s.skipped === "string" ? s.skipped : empty ? "No cases evaluated" : null;
    const error = typeof s.error === "string" ? s.error : null;
    const state: SuiteState = skipped !== null ? "skipped" : s.passed ? "passed" : "failed";
    return [{ suite, label: suiteLabel(suite), state, facts: suiteFacts(suite, s), note: skipped ?? error }];
  });
}

/** "All 4 suites passed" / "3 of 4 suites passed, 1 failed" / "…, 1 skipped". */
export function passSummary(lines: readonly SuiteLine[]): string {
  if (lines.length === 0) return "No suites ran";
  const ran = lines.filter((l) => l.state !== "skipped");
  const passed = ran.filter((l) => l.state === "passed").length;
  const failed = ran.length - passed;
  const skipped = lines.length - ran.length;
  const skippedText = skipped ? `, ${skipped} skipped` : "";
  if (ran.length === 0) return `No cases evaluated, ${skipped} skipped`;
  if (failed === 0) return `${ran.length === 1 ? "The suite" : `All ${ran.length} suites`} passed${skippedText}`;
  return `${passed} of ${ran.length} ${ran.length === 1 ? "suite" : "suites"} passed, ${failed} failed${skippedText}`;
}

export interface FailingItem {
  key: string;
  title: string;
  detail: string;
  runId: string | null;
}

const ships = (status: string) => status === "approved";

/** The cases that made a suite fail, read from the suite run's results. */
export function failingItems(suite: EvalSuite, results: EvalSuiteResults | undefined): FailingItem[] {
  if (!results) return [];
  switch (suite) {
    case "invariants":
      return (results.invariants ?? [])
        .filter((r) => !r.passed)
        .map((r) => {
          const hunks = r.hunks.filter((h) => !h.passed && ships(h.reviewStatus));
          const detail =
            r.error ??
            (hunks.map((h) => `Edit ${h.ordinal} (${h.reviewStatus}): ${h.failedChecks.map(label).join(", ")}`).join("; ") ||
              "A shipping edit breaks a current guardrail");
          return { key: r.runId, title: r.pageUrl ? pathOf(r.pageUrl) : r.runId, detail, runId: r.runId };
        });
    case "negative_controls":
      return missedControls(results.negative_controls?.controls ?? []).map((c, i) => ({
        key: `${c.control}@${c.target}#${i}`,
        title: `${label(c.control)} at ${controlTarget(c.target)}`,
        detail: c.evidence,
        runId: null,
      }));
    case "regressions":
      return (results.regressions ?? [])
        .filter((r) => r.status === "not_caught" || r.status === "error")
        .map((r) => ({ key: r.caseId, title: r.name, detail: r.detail, runId: null }));
    case "golden":
      return (results.golden ?? [])
        .filter((r) => r.change === "loosened" || r.status === "error")
        .map((r) => ({
          key: r.caseId,
          title: r.pageUrl ? pathOf(r.pageUrl) : r.name,
          detail: r.change === "loosened" ? `Verdict loosened: stored fail, now passes. ${r.detail}`.trim() : r.detail,
          runId: r.runId,
        }));
    case "judge":
      return (results.judge ?? [])
        .filter((r) => r.status === "error" || (r.status === "judged" && !r.caught))
        .map((r) => ({ key: r.caseId, title: r.name, detail: r.detail, runId: null }));
  }
}

/** Id of the newest suite run (the list is newest first) that included `suite`. */
export function latestRunWith(items: readonly Pick<EvalSuiteRunItem, "id" | "suites">[], suite: EvalSuite): string | null {
  return items.find((r) => r.suites.includes(suite))?.id ?? null;
}

/* ------------------------------------------------------------------ */
/* Judge cost                                                          */
/* ------------------------------------------------------------------ */

export interface JudgeBasis {
  /** "ledger": this workspace's past judge calls; "rounds": the committed M1 rounds' judge spend per page. */
  source: "ledger" | "rounds";
  calls: number;
  totalUsd: number;
}

export interface JudgeEstimate {
  basis: JudgeBasis | null;
  perCallUsd: number | null;
  /** Upper bound on LLM calls: one per regression case the deterministic layer does not already catch. */
  maxCalls: number;
  maxUsd: number | null;
}

/**
 * Cost of the opt-in judge suite from real past spend. Prefers this workspace's cost ledger (purpose "judge"); falls
 * back to the committed rounds (judge spend ÷ pages judged).
 */
export function judgeEstimate(opts: {
  ledger: { calls: number; costUsd: number } | null | undefined;
  rounds: readonly RoundHeadline[] | null | undefined;
  regressionCases: number;
  caughtDeterministically: number | null;
}): JudgeEstimate {
  let basis: JudgeBasis | null = null;
  if (opts.ledger && opts.ledger.calls > 0) basis = { source: "ledger", calls: opts.ledger.calls, totalUsd: opts.ledger.costUsd };
  else if (opts.rounds?.length) {
    const judged = opts.rounds.filter((r) => r.cost.byPurpose.judge !== undefined);
    const calls = judged.reduce((a, r) => a + r.pages.total, 0);
    const totalUsd = judged.reduce((a, r) => a + (r.cost.byPurpose.judge ?? 0), 0);
    if (calls > 0) basis = { source: "rounds", calls, totalUsd };
  }
  const perCallUsd = basis ? basis.totalUsd / basis.calls : null;
  const maxCalls = Math.max(0, opts.regressionCases - (opts.caughtDeterministically ?? 0));
  return { basis, perCallUsd, maxCalls, maxUsd: perCallUsd === null ? null : perCallUsd * maxCalls };
}
