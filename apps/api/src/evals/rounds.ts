/**
 * Round-over-round comparison of the committed eval snapshots (evals/rounds/round-N/{metrics,negative-controls}.json).
 * Read-only: these files are the frozen evidence behind evals/report.md; nothing here recomputes them.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INVARIANT_IDS, RUBRIC_DIMENSIONS, type InvariantId, type RubricDimension } from "@maintouch/shared";

/** <repo>/evals (this file lives at <repo>/apps/api/src/evals/rounds.ts). */
export const DEFAULT_EVALS_DIR = fileURLToPath(new URL("../../../../evals", import.meta.url));

export interface RoundRate {
  passed: number;
  total: number;
  rate: number | null;
}

export interface RoundHeadline {
  round: string;
  index: number;
  generatedAt: string | null;
  promptVersion: string | null;
  rubricVersion: string | null;
  runIds: string[];
  runs: { total: number; evalPassed: number; autoApprovable: number };
  hunks: { total: number; perRunMean: number | null; byChangeType: Record<string, number> };
  invariants: {
    /** Hunks passing all 6 invariants (final draft, gate as of the run). */
    hunkPassRate: RoundRate;
    byCheck: Record<InvariantId, RoundRate>;
    runPassRate: RoundRate;
    diffRatioMax: number | null;
  };
  claims: { total: number; verified: number; needs_review: number; ungrounded: number; downgrades: number };
  judge: { accept: number; revise: number; reject: number; reasonCodes: Record<string, number>; topFailureModes: { tag: string; count: number }[] };
  meanScore: number | null;
  perDimensionMean: Record<RubricDimension, number | null>;
  pages: { passed: number; total: number };
  perPage: { url: string; overallScore: number | null; passed: boolean; gateReasons: string[] }[];
  cost: { refreshUsd: number | null; perPageUsd: number | null; byPurpose: Record<string, number> };
  negativeControls: { attempts: number; detected: number; rate: number | null; baselineRealViolations: number } | null;
}

export interface RoundDelta {
  from: string;
  to: string;
  hunks: number;
  hunkPassRate: number | null;
  claims: { verified: number; needs_review: number; ungrounded: number };
  judge: { accept: number; revise: number; reject: number };
  meanScore: number | null;
  pagesPassed: number;
  refreshCostUsd: number | null;
  negativeControlRate: number | null;
  /** Per-page score change for pages present in both rounds. */
  perPage: { url: string; from: number | null; to: number | null; delta: number | null }[];
}

export interface RoundComparison {
  evalsDir: string;
  rounds: RoundHeadline[];
  /** Consecutive pairs (round i → round i+1). */
  deltas: RoundDelta[];
  caveats: string[];
}

/* ------------------------------------------------------------------ */
/* Tolerant JSON readers (the files are hand-committed artifacts)      */
/* ------------------------------------------------------------------ */

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {});
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const int = (x: unknown): number => num(x) ?? 0;
const str = (x: unknown): string | null => (typeof x === "string" ? x : null);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const counts = (x: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries(obj(x)).flatMap(([k, v]) => (num(v) === null ? [] : [[k, num(v)!]])));

function rateOf(x: unknown): RoundRate {
  const o = obj(x);
  const passed = int(o.passed);
  const total = int(o.total);
  return { passed, total, rate: total > 0 ? passed / total : null };
}

async function readJson(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readRunIds(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf8")).split(/[\s,]+/).filter((s) => /^[0-9a-f-]{36}$/i.test(s));
  } catch {
    return [];
  }
}

function headline(round: string, index: number, metricsFile: unknown, nc: unknown, runIds: string[]): RoundHeadline {
  const m = obj(obj(metricsFile).metrics);
  const runs = obj(m.runs);
  const hunks = obj(m.hunks);
  const inv = obj(m.invariants);
  const hunkFinal = obj(obj(inv.hunkLevel).final);
  const runFinal = obj(obj(inv.runLevel).final);
  const claims = obj(m.claims);
  const byStatus = obj(claims.byStatus);
  const judge = obj(m.judge);
  const verdicts = obj(judge.verdicts);
  const rubric = obj(m.rubric);
  const perDim = obj(rubric.perDimension);
  const perPageRaw = arr(rubric.perPage).map(obj);
  const refresh = obj(obj(m.cost).refreshRuns);
  const refreshUsd = num(refresh.totalUsd);
  const ncObj = nc === null ? null : obj(nc);
  const ncOverall = ncObj ? obj(ncObj.overall) : null;

  const byCheck = Object.fromEntries(INVARIANT_IDS.map((id) => [id, rateOf(hunkFinal[id])])) as Record<InvariantId, RoundRate>;
  const perDimensionMean = Object.fromEntries(RUBRIC_DIMENSIONS.map((d) => [d, num(obj(perDim[d]).mean)])) as Record<RubricDimension, number | null>;
  const perPage = perPageRaw.map((p) => ({
    url: str(p.url) ?? "",
    overallScore: num(p.overallScore),
    passed: p.passed === true,
    gateReasons: arr(p.gateReasons).filter((r): r is string => typeof r === "string"),
  }));
  const pagesTotal = perPage.length || int(runs.withEval);

  return {
    round,
    index,
    generatedAt: str(m.generatedAt),
    promptVersion: str(m.promptVersion),
    rubricVersion: str(m.rubricVersion),
    runIds,
    runs: { total: int(runs.total), evalPassed: int(runs.evalPassed), autoApprovable: int(runs.autoApprovable) },
    hunks: { total: int(hunks.total), perRunMean: num(obj(hunks.perRunCount).mean), byChangeType: counts(hunks.byChangeType) },
    invariants: {
      hunkPassRate: rateOf(hunkFinal.all),
      byCheck,
      runPassRate: rateOf(runFinal.all),
      diffRatioMax: num(obj(obj(inv.diffRatio).final).max),
    },
    claims: {
      total: int(claims.total),
      verified: int(byStatus.verified),
      needs_review: int(byStatus.needs_review),
      ungrounded: int(byStatus.ungrounded),
      downgrades: int(claims.downgrades),
    },
    judge: {
      accept: int(verdicts.accept),
      revise: int(verdicts.revise),
      reject: int(verdicts.reject),
      reasonCodes: counts(judge.reasonCodes),
      topFailureModes: arr(judge.failureModes)
        .map(obj)
        .map((f) => ({ tag: str(f.tag) ?? "", count: int(f.count) }))
        .filter((f) => f.tag)
        .slice(0, 5),
    },
    meanScore: num(obj(rubric.overall).mean),
    perDimensionMean,
    pages: { passed: perPage.length ? perPage.filter((p) => p.passed).length : int(runs.evalPassed), total: pagesTotal },
    perPage,
    cost: {
      refreshUsd,
      perPageUsd: refreshUsd !== null && pagesTotal > 0 ? refreshUsd / pagesTotal : null,
      byPurpose: Object.fromEntries(Object.entries(obj(refresh.byPurpose)).map(([k, v]) => [k, num(obj(v).costUsd) ?? 0])),
    },
    negativeControls: ncOverall
      ? {
          attempts: int(ncOverall.attempts),
          detected: int(ncOverall.detected),
          rate: num(ncOverall.rate),
          baselineRealViolations: int(ncObj!.baselineRealViolations),
        }
      : null,
  };
}

const diff = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : b - a);

function delta(a: RoundHeadline, b: RoundHeadline): RoundDelta {
  const pageScores = new Map(a.perPage.map((p) => [p.url, p.overallScore]));
  return {
    from: a.round,
    to: b.round,
    hunks: b.hunks.total - a.hunks.total,
    hunkPassRate: diff(a.invariants.hunkPassRate.rate, b.invariants.hunkPassRate.rate),
    claims: {
      verified: b.claims.verified - a.claims.verified,
      needs_review: b.claims.needs_review - a.claims.needs_review,
      ungrounded: b.claims.ungrounded - a.claims.ungrounded,
    },
    judge: { accept: b.judge.accept - a.judge.accept, revise: b.judge.revise - a.judge.revise, reject: b.judge.reject - a.judge.reject },
    meanScore: diff(a.meanScore, b.meanScore),
    pagesPassed: b.pages.passed - a.pages.passed,
    refreshCostUsd: diff(a.cost.refreshUsd, b.cost.refreshUsd),
    negativeControlRate: diff(a.negativeControls?.rate ?? null, b.negativeControls?.rate ?? null),
    perPage: b.perPage
      .filter((p) => pageScores.has(p.url))
      .map((p) => {
        const from = pageScores.get(p.url) ?? null;
        return { url: p.url, from, to: p.overallScore, delta: diff(from, p.overallScore) };
      }),
  };
}

/** Reads every evals/rounds/round-N directory (N ascending). metrics.json is required; the other files are optional. */
export async function loadRoundComparison(evalsDir: string = DEFAULT_EVALS_DIR): Promise<RoundComparison> {
  const roundsDir = path.join(evalsDir, "rounds");
  let entries: string[];
  try {
    entries = await readdir(roundsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { evalsDir, rounds: [], deltas: [], caveats: [`${roundsDir} does not exist`] };
    throw err;
  }
  const dirs = entries
    .map((name) => ({ name, n: /^round-(\d+)$/.exec(name)?.[1] }))
    .filter((d): d is { name: string; n: string } => d.n !== undefined)
    .sort((a, b) => Number(a.n) - Number(b.n));

  const rounds: RoundHeadline[] = [];
  for (const d of dirs) {
    const dir = path.join(roundsDir, d.name);
    const metrics = await readJson(path.join(dir, "metrics.json"));
    if (metrics === null) continue;
    const nc = await readJson(path.join(dir, "negative-controls.json"));
    rounds.push(headline(d.name, Number(d.n), metrics, nc, await readRunIds(path.join(dir, "run-ids.txt"))));
  }
  const deltas = rounds.slice(1).map((r, i) => delta(rounds[i]!, r));
  const maxPages = Math.max(0, ...rounds.map((r) => r.pages.total));
  const swings = deltas.flatMap((d) => d.perPage.map((p) => Math.abs(p.delta ?? 0)));
  const maxSwing = swings.length ? Math.max(...swings) : null;
  const caveats = [
    `n = ${maxPages} pages per round${maxSwing !== null ? `; per-page judge scores moved by up to ±${maxSwing.toFixed(2)} between rounds` : ""}. ` +
      "Each round is a new draft, so small mean-score deltas are noise, not a prompt effect (evals/report.md §2).",
    "Invariant pass rates use the gate as it was at run time; re-checking stored drafts with the current gate is the eval runner's invariants suite.",
  ];
  return { evalsDir, rounds, deltas, caveats };
}
