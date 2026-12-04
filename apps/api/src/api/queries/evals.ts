/**
 * Evals view reads: the M1 golden set (evals/golden-set.json, filtered to this workspace's runs) + golden eval_cases,
 * negative controls (evals/negative-controls.json + the latest persisted suite run), eval cases, eval suite runs.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { evalCases, evalRuns, evalSuiteRuns, pages, refreshRuns } from "../../db/schema.js";
import type { GoldenSet } from "../../evals/golden.js";
import type { NegativeControlSummary } from "../../evals/negative-controls.js";
import { notFound } from "../errors.js";
import { iso, windowTotal } from "../serialize.js";
import { requireWorkspace } from "./workspaces.js";

/** Repo-root `evals/` (this file is apps/api/src/api/queries/evals.ts). */
export const DEFAULT_EVALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../evals");

async function readJsonFile<T>(file: string): Promise<{ data: T; path: string } | null> {
  try {
    return { data: JSON.parse(await readFile(file, "utf8")) as T, path: file };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function getGolden(db: Db, workspaceId: string, evalsDir = DEFAULT_EVALS_DIR) {
  await requireWorkspace(db, workspaceId);
  const file = await readJsonFile<GoldenSet>(path.join(evalsDir, "golden-set.json"));
  const fileRunIds = file?.data.runs.map((r) => r.runId) ?? [];
  const [ownRuns, cases] = await Promise.all([
    fileRunIds.length
      ? db
          .select({ id: refreshRuns.id, state: refreshRuns.state })
          .from(refreshRuns)
          .where(and(eq(refreshRuns.workspaceId, workspaceId), inArray(refreshRuns.id, fileRunIds)))
      : Promise.resolve([]),
    db
      .select({
        id: evalCases.id,
        name: evalCases.name,
        source: evalCases.source,
        pageId: evalCases.pageId,
        pageUrl: pages.url,
        refreshRunId: evalCases.refreshRunId,
        input: evalCases.input,
        expectation: evalCases.expectation,
        createdAt: evalCases.createdAt,
      })
      .from(evalCases)
      .leftJoin(pages, eq(pages.id, evalCases.pageId))
      .where(and(eq(evalCases.workspaceId, workspaceId), eq(evalCases.kind, "golden")))
      .orderBy(desc(evalCases.createdAt)),
  ]);
  const caseIds = cases.map((c) => c.id);
  const latestEvals = caseIds.length
    ? await db
        .selectDistinctOn([evalRuns.evalCaseId], {
          evalCaseId: evalRuns.evalCaseId,
          id: evalRuns.id,
          overallScore: evalRuns.overallScore,
          passed: evalRuns.passed,
          gateReasons: evalRuns.gateReasons,
          createdAt: evalRuns.createdAt,
        })
        .from(evalRuns)
        .where(inArray(evalRuns.evalCaseId, caseIds))
        .orderBy(evalRuns.evalCaseId, desc(evalRuns.createdAt))
    : [];
  const evalByCase = new Map(latestEvals.map((e) => [e.evalCaseId, e]));
  const own = new Map(ownRuns.map((r) => [r.id, r.state]));
  const runs = (file?.data.runs ?? []).filter((r) => own.has(r.runId));
  return {
    file: file
      ? {
          path: file.path,
          generatedAt: file.data.generatedAt,
          promptVersion: file.data.promptVersion,
          rubricVersion: file.data.rubricVersion,
          provider: file.data.provider,
          engines: file.data.engines,
          runCount: file.data.runCount,
          matchedRuns: runs.length,
        }
      : null,
    runs: runs.map((r) => ({
      runId: r.runId,
      currentState: own.get(r.runId) ?? null,
      page: { url: r.page.url, path: r.page.path, title: r.page.title },
      priorityScore: r.priority.score,
      hunks: r.hunks.length,
      hunksPassingInvariants: r.hunks.filter((h) => h.invariantsPassed).length,
      claimSummary: r.claimSummary,
      eval: r.eval
        ? {
            overallScore: r.eval.overallScore,
            passed: r.eval.passed,
            gateReasons: r.eval.gateReasons,
            scores: r.eval.judge.scores.map((s) => ({ dimension: s.dimension, score: s.score })),
            verdicts: {
              accept: r.eval.judge.hunkVerdicts.filter((v) => v.verdict === "accept").length,
              revise: r.eval.judge.hunkVerdicts.filter((v) => v.verdict === "revise").length,
              reject: r.eval.judge.hunkVerdicts.filter((v) => v.verdict === "reject").length,
            },
            failureModes: r.eval.judge.failureModes,
            judgeModel: r.eval.judgeModel,
          }
        : null,
      invariants: {
        initialPassed: r.invariants.initial?.passed ?? null,
        finalPassed: r.invariants.final?.passed ?? null,
        diffRatio: r.invariants.final?.diffRatio ?? null,
      },
      costUsd: r.cost.totalUsd,
    })),
    cases: cases.map((c) => {
      const e = evalByCase.get(c.id);
      return {
        ...c,
        createdAt: iso(c.createdAt),
        latestEval: e ? { id: e.id, overallScore: e.overallScore, passed: e.passed, gateReasons: e.gateReasons, createdAt: iso(e.createdAt) } : null,
      };
    }),
  };
}

async function latestSuiteRun(db: Db, workspaceId: string, suite: string) {
  const [row] = await db
    .select()
    .from(evalSuiteRuns)
    .where(and(eq(evalSuiteRuns.workspaceId, workspaceId), sql`${evalSuiteRuns.suites} @> ${JSON.stringify([suite])}::jsonb`))
    .orderBy(desc(evalSuiteRuns.createdAt))
    .limit(1);
  return row ? { ...row, createdAt: iso(row.createdAt) } : null;
}

export async function getNegativeControls(db: Db, workspaceId: string, evalsDir = DEFAULT_EVALS_DIR) {
  const ws = await requireWorkspace(db, workspaceId);
  const file = await readJsonFile<NegativeControlSummary>(path.join(evalsDir, "negative-controls.json"));
  const origin = new URL(ws.siteUrl).origin;
  return {
    file: file
      ? {
          path: file.path,
          // The committed artifact was produced for one site; say whether it describes this workspace.
          matchesWorkspace: file.data.pages.length > 0 && file.data.pages.every((u) => u.startsWith(origin)),
          ...file.data,
        }
      : null,
    latestSuiteRun: await latestSuiteRun(db, workspaceId, "negative_controls"),
  };
}

export async function listEvalCases(db: Db, workspaceId: string, opts: { kind?: "golden" | "regression"; limit: number; offset: number }) {
  await requireWorkspace(db, workspaceId);
  const conds: SQL[] = [eq(evalCases.workspaceId, workspaceId)];
  if (opts.kind) conds.push(eq(evalCases.kind, opts.kind));
  const rows = await db
    .select({
      id: evalCases.id,
      kind: evalCases.kind,
      source: evalCases.source,
      name: evalCases.name,
      pageId: evalCases.pageId,
      pageUrl: pages.url,
      refreshRunId: evalCases.refreshRunId,
      hunkId: evalCases.hunkId,
      input: evalCases.input,
      expectation: evalCases.expectation,
      createdAt: evalCases.createdAt,
      total: sql<number>`count(*) over()::int`,
    })
    .from(evalCases)
    .leftJoin(pages, eq(pages.id, evalCases.pageId))
    .where(and(...conds))
    .orderBy(desc(evalCases.createdAt), evalCases.id)
    .limit(opts.limit)
    .offset(opts.offset);
  const total = await windowTotal(rows, opts.offset, async () => {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(evalCases).where(and(...conds));
    return r?.n ?? 0;
  });
  return {
    items: rows.map(({ total: _t, ...r }) => ({ ...r, createdAt: iso(r.createdAt) })),
    total,
    limit: opts.limit,
    offset: opts.offset,
  };
}

export async function listEvalSuiteRuns(db: Db, workspaceId: string, opts: { limit: number; offset: number; includeResults: boolean }) {
  await requireWorkspace(db, workspaceId);
  const rows = await db
    .select({
      id: evalSuiteRuns.id,
      trigger: evalSuiteRuns.trigger,
      suites: evalSuiteRuns.suites,
      passed: evalSuiteRuns.passed,
      summary: evalSuiteRuns.summary,
      results: evalSuiteRuns.results,
      costUsd: evalSuiteRuns.costUsd,
      durationMs: evalSuiteRuns.durationMs,
      createdAt: evalSuiteRuns.createdAt,
      total: sql<number>`count(*) over()::int`,
    })
    .from(evalSuiteRuns)
    .where(eq(evalSuiteRuns.workspaceId, workspaceId))
    .orderBy(desc(evalSuiteRuns.createdAt))
    .limit(opts.limit)
    .offset(opts.offset);
  const total = await windowTotal(rows, opts.offset, async () => {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(evalSuiteRuns).where(eq(evalSuiteRuns.workspaceId, workspaceId));
    return r?.n ?? 0;
  });
  return {
    items: rows.map(({ total: _t, results, ...r }) => ({
      ...r,
      createdAt: iso(r.createdAt),
      ...(opts.includeResults ? { results } : {}),
    })),
    total,
    limit: opts.limit,
    offset: opts.offset,
  };
}

export async function getEvalSuiteRun(db: Db, workspaceId: string, suiteRunId: string) {
  await requireWorkspace(db, workspaceId);
  const [row] = await db
    .select()
    .from(evalSuiteRuns)
    .where(and(eq(evalSuiteRuns.id, suiteRunId), eq(evalSuiteRuns.workspaceId, workspaceId)));
  if (!row) throw notFound("eval suite run", suiteRunId);
  return { ...row, createdAt: iso(row.createdAt) };
}
