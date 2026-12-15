import { getCallLimit, setCallLimit } from "../llm/call-limit.js";
import { Hono } from "hono";
import { z } from "zod";
import { requireEngine, type AppDeps } from "../api/deps.js";
import { aeoProbeStatus, requestAeoProbe, saveQuestions } from "../aeo/jobs.js";
import { requireWorkspace } from "../api/queries/workspaces.js";
import { COST_GROUPS, getCosts } from "../api/queries/costs.js";
import { getAeo, getCooldowns, getPriorities } from "../api/queries/signals.js";
import { parseJson, parseParams, parseQuery, queryBool, uuid, WsParams } from "../api/validate.js";

const Limit = z.number().int().min(0).max(2_147_483_647).nullable();
const DailyLimit = z.strictObject({ limit: Limit, expected: Limit });
const CostsQuery = z.object({
  groupBy: z.enum(COST_GROUPS).default("purpose"),
  since: z
    .union([z.iso.datetime({ offset: true }), z.iso.date()])
    .transform((s) => new Date(s))
    .optional(),
});

const QuestionIds = z.array(uuid).max(5);
const Questions = z.strictObject({ questions: z.array(z.string().trim().min(3).max(500)).min(1).max(5), expected: QuestionIds });
const ProbeBody = z.strictObject({ questionIds: QuestionIds.optional(), requestId: uuid.optional(), runsPerPrompt: z.number().int().min(1).max(3).optional(), retryBatchId: uuid.optional() })
  .refine((body) => !(body.retryBatchId && body.runsPerPrompt), { message: "A resumed batch keeps its original sample count." });
const AeoQuery = z.object({ batchId: uuid.optional() });

const PrioritiesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(5),
  batchId: uuid.optional(),
  /** Bypass the fingerprint-guarded memo. */
  fresh: queryBool.optional(),
});

/** AEO visibility, dry-run priorities, cost ledger, cooldowns and manual visibility checks. */
export function signalRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get("/workspaces/:ws/aeo", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getAeo(db, ws, parseQuery(c, AeoQuery)));
  });

  app.get("/workspaces/:ws/aeo/probe", async (c) => {
    const { ws } = parseParams(c, WsParams);
    await requireWorkspace(db, ws);
    return c.json(await aeoProbeStatus(db, ws, deps.engine));
  });

  app.post("/workspaces/:ws/aeo/questions", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { questions, expected } = await parseJson(c, Questions);
    return c.json(await saveQuestions(db, ws, requireEngine(deps, "save questions"), questions, expected));
  });

  app.post("/workspaces/:ws/aeo/probe", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, ProbeBody);
    return c.json(await requestAeoProbe(db, ws, requireEngine(deps, "start a visibility check"), body), 202);
  });

  app.get("/workspaces/:ws/priorities", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getPriorities(db, ws, parseQuery(c, PrioritiesQuery)));
  });

  // Read the same UTC counter the workers reserve against, without aggregating the ledger.
  app.get("/workspaces/:ws/costs/limit", async (c) => {
    const { ws } = parseParams(c, WsParams);
    c.header("Cache-Control", "no-store");
    return c.json(await getCallLimit(db, ws));
  });

  app.post("/workspaces/:ws/costs/limit", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const { limit, expected } = await parseJson(c, DailyLimit);
    return c.json(await setCallLimit(db, ws, limit, expected));
  });

  app.get("/workspaces/:ws/costs", async (c) => {
    const { ws } = parseParams(c, WsParams);
    return c.json(await getCosts(db, ws, parseQuery(c, CostsQuery)));
  });

  app.get("/workspaces/:ws/cooldowns", async (c) => c.json(await getCooldowns(db, parseParams(c, WsParams).ws)));

  return app;
}
