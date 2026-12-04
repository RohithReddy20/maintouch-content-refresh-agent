/** Evals view reads: golden set (file + eval_cases), negative controls, cases, suite runs. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const MISSING = "00000000-0000-4000-8000-000000000000";
let fx: SeededApiFixture;
let evalsDir: string;
let app: ReturnType<typeof testApp>;

function goldenRun(runId: string, url: string) {
  return {
    runId,
    page: { url, path: new URL(url).pathname, title: "T" },
    priority: { score: 0.5, breakdown: null },
    hunks: [{ invariantsPassed: true }, { invariantsPassed: false }],
    claimSummary: { verified: 3, needs_review: 1, ungrounded: 0 },
    invariants: { initial: { passed: false, diffRatio: 0.04 }, final: { passed: false, diffRatio: 0.04 } },
    eval: {
      overallScore: 3.6,
      passed: false,
      gateReasons: ["mean < 3.5"],
      judgeModel: "opus",
      judge: {
        scores: [{ dimension: "factual_grounding", score: 4, justification: "x" }],
        hunkVerdicts: [
          { hunkIndex: 0, verdict: "accept", reasonCode: null, note: "" },
          { hunkIndex: 1, verdict: "reject", reasonCode: "too_aggressive", note: "" },
        ],
        failureModes: ["redundancy"],
        critique: "",
      },
    },
    cost: { totalUsd: 1.39 },
  };
}

beforeAll(async () => {
  fx = await seedApiFixture(db);
  evalsDir = await mkdtemp(path.join(tmpdir(), "maintouch-evals-"));
  await writeFile(
    path.join(evalsDir, "golden-set.json"),
    JSON.stringify({
      generatedAt: "2026-12-04T12:00:00.000Z",
      promptVersion: "p@v2",
      rubricVersion: "r@v1",
      provider: "cli",
      providers: ["cli"],
      engines: ["claude-cli:opus"],
      runCount: 2,
      runs: [goldenRun(fx.runId, fx.site.urls.target), goldenRun(MISSING, "https://other.example/blogs/x")],
    }),
  );
  await writeFile(
    path.join(evalsDir, "negative-controls.json"),
    JSON.stringify({
      generatedAt: "2026-12-04T12:00:00.000Z",
      pages: [fx.site.urls.target],
      controls: [{ control: "dropped_link", gate: "internal_links_preserved", target: "/x#0", detected: true, evidence: "e" }],
      byControl: { dropped_link: { attempts: 1, detected: 1, rate: 1 } },
      overall: { attempts: 1, detected: 1, rate: 1 },
      baselineRealViolations: 0,
    }),
  );
  app = testApp(db, { evalsDir });
});

afterAll(async () => {
  await cleanupApiFixture(db, fx);
  await rm(evalsDir, { recursive: true, force: true });
  await closeDb();
});

describe("evals", () => {
  it("GET /evals/golden keeps only this workspace's runs from the file and lists golden cases", async () => {
    const body = await json<{
      file: { runCount: number; matchedRuns: number; promptVersion: string };
      runs: { runId: string; currentState: string; hunks: number; hunksPassingInvariants: number; eval: { verdicts: Record<string, number>; scores: unknown[] } }[];
      cases: { name: string; source: string; latestEval: unknown }[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/golden`));
    expect(body.file).toMatchObject({ runCount: 2, matchedRuns: 1, promptVersion: "p@v2" });
    expect(body.runs).toEqual([
      expect.objectContaining({ runId: fx.runId, currentState: "awaiting_approval", hunks: 2, hunksPassingInvariants: 1 }),
    ]);
    expect(body.runs[0]?.eval.verdicts).toEqual({ accept: 1, revise: 0, reject: 1 });
    expect(body.cases).toEqual([expect.objectContaining({ name: "golden:/blogs/answer-engine-optimization-guide", source: "m1_golden", latestEval: null })]);
  });

  it("GET /evals/golden tolerates a missing file", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "maintouch-evals-empty-"));
    try {
      const body = await json<{ file: unknown; runs: unknown[] }>(
        await testApp(db, { evalsDir: empty }).request(`/api/workspaces/${fx.workspaceId}/evals/golden`),
      );
      expect(body).toMatchObject({ file: null, runs: [] });
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("GET /evals/negative-controls returns the artifact + latest persisted suite run", async () => {
    const body = await json<{ file: { matchesWorkspace: boolean; overall: { rate: number } }; latestSuiteRun: { id: string; suites: string[] } }>(
      await app.request(`/api/workspaces/${fx.workspaceId}/evals/negative-controls`),
    );
    expect(body.file).toMatchObject({ matchesWorkspace: true, overall: { rate: 1 } });
    expect(body.latestSuiteRun).toMatchObject({ id: fx.suiteRunId, suites: ["invariants", "negative_controls"] });
  });

  it("GET /evals/cases filters by kind", async () => {
    type Cases = { items: { id: string; kind: string; pageUrl: string }[]; total: number };
    const all = await json<Cases>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/cases`));
    expect(all.total).toBe(2);
    const reg = await json<Cases>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/cases?kind=regression`));
    expect(reg.items).toEqual([expect.objectContaining({ id: fx.regressionCaseId, kind: "regression", pageUrl: fx.site.urls.target })]);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/evals/cases?kind=other`), 400);
  });

  it("GET /evals/runs lists suite runs (results opt-in) and /evals/runs/:id returns one", async () => {
    type Runs = { items: { id: string; passed: boolean; results?: unknown }[]; total: number };
    const list = await json<Runs>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/runs`));
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ id: fx.suiteRunId, passed: true });
    expect(list.items[0]).not.toHaveProperty("results");
    const full = await json<Runs>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/runs?includeResults=true`));
    expect(full.items[0]?.results).toEqual({ controls: [{ control: "dropped_link", detected: true }] });
    const one = await json<{ id: string; results: unknown }>(await app.request(`/api/workspaces/${fx.workspaceId}/evals/runs/${fx.suiteRunId}`));
    expect(one.id).toBe(fx.suiteRunId);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/evals/runs/${MISSING}`), 404);
  });

  it("404s for unknown workspaces", async () => {
    for (const p of ["evals/golden", "evals/negative-controls", "evals/cases", "evals/runs"]) {
      await json(await app.request(`/api/workspaces/${MISSING}/${p}`), 404);
    }
  });
});
