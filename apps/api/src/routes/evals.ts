import { requireCallCapacity } from "../llm/call-limit.js";
import { Hono } from "hono";
import { z } from "zod";
import type { AppDeps } from "../api/deps.js";
import { ApiError } from "../api/errors.js";
import {
  getEvalSuiteRun,
  getGolden,
  getNegativeControls,
  listEvalCases,
  listEvalSuiteRuns,
} from "../api/queries/evals.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { pagination, parseJson, parseParams, parseQuery, queryBool, uuid, WsParams } from "../api/validate.js";
import { loadRoundComparison } from "../evals/rounds.js";
import { EVAL_SUITES, runEvalSuite } from "../evals/runner.js";

const CasesQuery = z.object({ kind: z.enum(["golden", "regression"]).optional(), ...pagination(100, 500) });
const SuiteRunsQuery = z.object({ includeResults: queryBool.default(false), ...pagination(20, 100) });
const RunSuiteBody = z.strictObject({
  /** Default: every deterministic suite (invariants, negative_controls, regressions, golden). */
  suites: z.array(z.enum(EVAL_SUITES)).min(1).optional(),
  /** Runs for invariants / negative_controls (default: latest awaiting_approval / published run per page). */
  runIds: z.array(uuid).min(1).max(50).optional(),
  /** Also re-judge the regression cases the deterministic layer cannot catch (real LLM spend). */
  judge: z.boolean().optional(),
});

/** Evals view: reads, the on-demand eval runner (D's runEvalSuite) and the M1 round comparison. */
export function evalRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db, evalsDir } = deps;

  app.get("/workspaces/:ws/evals/golden", async (c) => c.json(await getGolden(db, parseParams(c, WsParams).ws, evalsDir)));

  app.get("/workspaces/:ws/evals/negative-controls", async (c) =>
    c.json(await getNegativeControls(db, parseParams(c, WsParams).ws, evalsDir)),
  );

  app.get("/workspaces/:ws/evals/cases", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listEvalCases(db, ws, parseQuery(c, CasesQuery)));
  });

  app.get("/workspaces/:ws/evals/runs", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await listEvalSuiteRuns(db, ws, parseQuery(c, SuiteRunsQuery)));
  });

  app.get("/workspaces/:ws/evals/runs/:suiteRunId", async (c) => {
    const { ws, suiteRunId } = parseParams(c, z.object({ ws: uuid, suiteRunId: uuid }));
    return c.json(await getEvalSuiteRun(db, ws, suiteRunId));
  });

  /** Synchronous: deterministic suites take well under a second; `judge` calls the LLM once per uncaught case. */
  app.post("/workspaces/:ws/evals/run", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, RunSuiteBody);
    await requireWorkspace(db, ws);
    const judge = body.judge === true || (body.suites?.includes("judge") ?? false);
    if (judge && !deps.llm) throw new ApiError(503, "llm_unavailable", "the judge suite needs an LLM provider; none is configured in this process");
    if (judge) await requireCallCapacity(db, ws);
    const suites = body.suites
      ? judge && !body.suites.includes("judge")
        ? [...body.suites, "judge" as const]
        : body.suites
      : judge
        ? [...EVAL_SUITES]
        : undefined;
    const result = await runEvalSuite(db, ws, {
      trigger: "api",
      ...(suites ? { suites } : {}),
      ...(body.runIds ? { runIds: body.runIds } : {}),
      ...(judge && deps.llm ? { llm: deps.llm } : {}),
    });
    return c.json(result);
  });

  app.get("/evals/rounds", async (c) => c.json(await loadRoundComparison(evalsDir)));

  return app;
}
