import { requireCallCapacity } from "../llm/call-limit.js";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ApiError, notFound } from "../api/errors.js";
import type { Db } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts, brandProfiles, workspaces } from "../db/schema.js";
import type { AnswerEngine, LlmProvider } from "../llm/types.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { WorkflowEngine } from "../worker/engine.js";
import { QUEUES, type AeoProbeJobData } from "../worker/queues.js";
import { latestWorkspaceJob, type WorkspaceJob } from "../worker/workspace-job.js";
import { runAeoProbes } from "./probe.js";
import { generateAeoPrompts, loadBrandContext, validatePromptSet } from "./prompts.js";

const MAX_QUESTIONS = 5;
export type AeoProbePhase = "idle" | "queued" | "running" | "completed" | "partial" | "failed";
export interface AeoProbeStatus {
  nextPlan: { promptCount: number; engineCount: number; generatePrompts: boolean; questions: { id: string; text: string }[] };
  workspaceId: string;
  status: AeoProbePhase;
  jobId: string | null;
  batchId: string | null;
  runsPerPrompt: number;
  promptCount: number;
  engineCount: number;
  total: number;
  ok: number;
  errors: number;
  error: string | null;
}

async function activeQuestions(db: DbExecutor, workspaceId: string) {
  const rows = await db.select({ id: aeoPrompts.id, text: aeoPrompts.text }).from(aeoPrompts)
    .where(and(eq(aeoPrompts.workspaceId, workspaceId), eq(aeoPrompts.active, true)))
    .orderBy(asc(aeoPrompts.createdAt), asc(aeoPrompts.id)).limit(MAX_QUESTIONS);
  return rows;
}

async function plannedProbe(db: DbExecutor, workspaceId: string, engine: WorkflowEngine | null) {
  const questions = await activeQuestions(db, workspaceId);
  const promptIds = questions.map(q => q.id);
  const engines = engine ? engine.probeEngines().map(({ slot, persona }) => ({ slot, persona })) : [];
  const nextPlan = { questions, promptCount: promptIds.length || MAX_QUESTIONS, engineCount: engines.length, generatePrompts: !promptIds.length };
  return { promptIds, engines, nextPlan };
}

async function describeJob(
  db: DbExecutor, job: WorkspaceJob<AeoProbeJobData>, nextPlan: AeoProbeStatus["nextPlan"],
): Promise<AeoProbeStatus> {
  const { workspaceId, batchId, promptIds, engines, runsPerPrompt } = job.data;
  const [samples] = await db.select({
    ok: sql<number>`count(*) filter (where ${aeoProbeRuns.status} = 'ok')::int`,
    errors: sql<number>`count(*) filter (where ${aeoProbeRuns.status} = 'error')::int`,
    error: sql<string | null>`left(min(${aeoProbeRuns.error}), 500)`,
  }).from(aeoProbeRuns).where(and(eq(aeoProbeRuns.workspaceId, workspaceId), eq(aeoProbeRuns.batchId, batchId)));
  const ok = samples?.ok ?? 0;
  const errors = samples?.errors ?? 0;
  const total = promptIds.length * engines.length * runsPerPrompt;
  let status: AeoProbePhase = "queued";
  let error = job.error;
  if (job.state === "active") status = "running";
  if (job.state === "failed" || job.state === "cancelled") {
    status = "failed";
    error ??= "The visibility check stopped before it finished.";
  }
  if (job.state === "completed") {
    if (ok === total) status = "completed";
    else {
      status = ok > 0 ? "partial" : "failed";
      error = job.error ?? samples?.error ?? "One or more answers were unavailable.";
    }
  }
  return { workspaceId, status, nextPlan, jobId: job.id, batchId, runsPerPrompt, promptCount: promptIds.length,
    engineCount: engines.length, total, ok, errors, error };
}

export async function aeoProbeStatus(db: Db, workspaceId: string, engine: WorkflowEngine | null): Promise<AeoProbeStatus> {
  const schema = engine?.schema ?? process.env.PGBOSS_SCHEMA ?? "pgboss";
  const [job, { nextPlan }] = await Promise.all([
    latestWorkspaceJob<AeoProbeJobData>(db, schema, QUEUES.aeoProbe, workspaceId, { checkQueueExists: !engine?.started }),
    plannedProbe(db, workspaceId, engine),
  ]);
  if (job) return describeJob(db, job, nextPlan);
  const { promptCount, engineCount } = nextPlan;
  return { workspaceId, status: "idle", jobId: null, batchId: null, nextPlan, promptCount, engineCount, runsPerPrompt: 1,
    total: promptCount * engineCount, ok: 0, errors: 0, error: null };
}

/** A question edit never starts a probe. Previously sampled questions keep their identity and answers. */
export async function saveQuestions(db: Db, workspaceId: string, engine: WorkflowEngine, texts: string[], expected: string[]) {
  await db.transaction(async tx => {
    const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    if (!ws) throw notFound("workspace", workspaceId);
    const job = await latestWorkspaceJob<AeoProbeJobData>(tx, engine.schema, QUEUES.aeoProbe, workspaceId);
    if (job && ["created", "active", "retry"].includes(job.state)) {
      throw new ApiError(409, "probe_in_progress", "Wait for the current check to finish before editing questions.");
    }
    const current = await activeQuestions(tx, workspaceId);
    if (current.map(q => q.id).join() !== expected.join()) throw new ApiError(409, "questions_changed", "The questions have changed. Reload and review them.");
    if (current.length === texts.length && current.every((q, i) => q.text === texts[i])) return;
    const { identity, profile } = await loadBrandContext(tx, workspaceId);
    if (!profile) throw new ApiError(409, "workspace_not_ready", "Finish the website profile first.");
    const questions = texts.map(text => ({ text, intent: "problem_solution" as const, topic: text }));
    const issues = validatePromptSet(questions, identity);
    if (issues.length) throw new ApiError(400, "validation_error", "Use distinct questions without your brand name. " + issues.join(". "));
    await tx.update(aeoPrompts).set({ active: false }).where(and(eq(aeoPrompts.workspaceId, workspaceId), aeoPrompts.active));
    const base = Date.now();
    await tx.insert(aeoPrompts).values(questions.map((q, i) => ({
      workspaceId, text: q.text, intent: "custom", topic: q.text, generatedBy: "owner", createdAt: new Date(base + i),
    })));
  });
  return aeoProbeStatus(db, workspaceId, engine);
}

export async function requestAeoProbe(
  db: Db, workspaceId: string, engine: WorkflowEngine, body: { questionIds?: string[]; runsPerPrompt?: number; retryBatchId?: string; requestId?: string },
): Promise<AeoProbeStatus> {
  return db.transaction(async (tx) => {
    const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    if (!ws) throw notFound("workspace", workspaceId);
    const { promptIds, engines, nextPlan } = await plannedProbe(tx, workspaceId, engine);
    if (body.requestId) {
      const prior = await latestWorkspaceJob<AeoProbeJobData>(tx, engine.schema, QUEUES.aeoProbe, workspaceId, { data: { requestId: body.requestId } });
      if (prior) {
        if ((body.questionIds && !prior.data.generatePrompts && prior.data.promptIds.join() !== body.questionIds.join()) || prior.data.retryOfBatchId !== body.retryBatchId || (!body.retryBatchId && prior.data.runsPerPrompt !== (body.runsPerPrompt ?? 1))) {
          throw new ApiError(409, "idempotency_conflict", "This request ID already belongs to a different visibility check.");
        }
        const attempt = await latestWorkspaceJob<AeoProbeJobData>(tx, engine.schema, QUEUES.aeoProbe, workspaceId, { data: { batchId: prior.data.batchId } });
        return describeJob(tx, attempt ?? prior, nextPlan);
      }
    }
    if (body.questionIds && !body.retryBatchId && promptIds.join() !== body.questionIds.join()) {
      throw new ApiError(409, "questions_changed", "The saved questions have changed. Review them before starting.");
    }
    const latest = await latestWorkspaceJob<AeoProbeJobData>(tx, engine.schema, QUEUES.aeoProbe, workspaceId);
    if (body.retryBatchId && latest?.data.batchId !== body.retryBatchId) throw notFound("latest visibility check", body.retryBatchId);
    const previous = latest ? await describeJob(tx, latest, nextPlan) : null;
    if (previous?.status === "queued" || previous?.status === "running") {
      if (body.requestId) throw new ApiError(409, "probe_in_progress", "A visibility check is already in progress for this website.");
      return previous;
    }
    if (body.retryBatchId && previous?.status === "completed") return previous;

    const [profile] = await tx.select({ id: brandProfiles.id }).from(brandProfiles)
      .where(and(eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true))).limit(1);
    if (!profile) throw new ApiError(409, "workspace_not_ready", "Finish website setup before starting a visibility check.");

    let data: AeoProbeJobData;
    if (body.retryBatchId && latest) {
      data = { ...latest.data, requestId: body.requestId, retryOfBatchId: body.retryBatchId };
    } else {
      if (!engines.length) throw new ApiError(503, "aeo_unavailable", "Configure an answer engine before starting a visibility check.");
      data = { workspaceId, batchId: randomUUID(), requestId: body.requestId, promptIds: promptIds.length ? promptIds : Array.from({ length: MAX_QUESTIONS }, () => randomUUID()),
        generatePrompts: nextPlan.generatePrompts, engines, runsPerPrompt: body.runsPerPrompt ?? 1 };
    }
    const minimum = body.retryBatchId ? 1
      : data.promptIds.length * engines.length * data.runsPerPrompt + Number(data.generatePrompts);
    await requireCallCapacity(tx, workspaceId, minimum);
    const id = await engine.enqueueAeoProbe(data, tx);
    return describeJob(tx, { id, state: "created", data, error: null }, nextPlan);
  });
}

export async function runAeoProbeJob(
  db: Db, llm: LlmProvider, available: AnswerEngine[], data: AeoProbeJobData, log: (message: string) => void,
) {
  const engines = data.engines.map(({ slot, persona }) => {
    const engine = available.find((candidate) => candidate.slot === slot && candidate.persona === persona);
    if (!engine) throw new Error(`Restore the configured answer engine "${persona}" to resume this visibility check.`);
    return engine;
  });
  if (data.generatePrompts) {
    const stored = await db.select({ id: aeoPrompts.id }).from(aeoPrompts)
      .where(and(eq(aeoPrompts.workspaceId, data.workspaceId), inArray(aeoPrompts.id, data.promptIds)));
    // Generating a prompt set is transactional. On restart all its questions already exist, or none do.
    if (!stored.length) {
      await generateAeoPrompts(db, llm, data.workspaceId, { count: data.promptIds.length, ids: data.promptIds, log });
    }
  }
  return runAeoProbes(db, engines, data.workspaceId, {
    promptIds: data.promptIds, resumeBatchId: data.batchId, runsPerPrompt: data.runsPerPrompt, concurrency: 2, log,
  });
}
