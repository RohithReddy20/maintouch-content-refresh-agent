/**
 * Approval Inbox actions: per-hunk review (approve / edit / reject → rule + regression case), gated bulk approve,
 * whole-run reject, publish (through the workflow engine; idempotent), rollback, CMS preview, rule decisions.
 * Gate semantics live in src/feedback (D) and src/publish (B); this layer validates input and maps errors.
 */
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { REJECTION_REASONS } from "@maintouch/shared";
import { requireEngine, type AppDeps } from "../api/deps.js";
import { ApiError, notFound } from "../api/errors.js";
import { publicationOf } from "../api/queries/runs.js";
import { parseJson, parseParams, parseQuery, RunParams, uuid } from "../api/validate.js";
import { CMS_ADAPTER_TYPES, refreshRuns } from "../db/schema.js";
import { bulkApprove, closeStaleDraft, rejectRun, REVIEW_ACTIONS, reviewHunk } from "../feedback/review.js";
import { acceptRule, dismissRule } from "../feedback/rules.js";
import { compareRunSource, listPublications, previewRun, rollbackPublication } from "../publish/service.js";

const ReviewBody = z
  .strictObject({
    action: z.enum(REVIEW_ACTIONS),
    reviewVersion: z.number().int().nonnegative().default(0),
    confirmation: z.strictObject({
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      reason: z.string().trim().min(1).max(500),
    }).optional(),
    /** edit: the reviewer's replacement for the hunk's proposed text. */
    editedText: z.string().max(20_000).optional(),
    /** reject: why (seeds the proposed rule + regression eval case). */
    reason: z.enum(REJECTION_REASONS).optional(),
    note: z.string().max(2000).optional(),
  })
  .refine(b => !b.confirmation || b.action === "approve", { message: "Confirmations only apply to approvals." })
  .refine((b) => b.action !== "edit" || (b.editedText ?? "").trim().length > 0, {
    message: "action \"edit\" requires non-empty editedText",
    path: ["editedText"],
  })
  .refine((b) => b.action !== "reject" || b.reason !== undefined, {
    message: `action "reject" requires a reason (${REJECTION_REASONS.join(", ")})`,
    path: ["reason"],
  });

const BulkApproveBody = z.strictObject({
  /** Default: every pending hunk of the run. */
  hunkIds: z.array(uuid).min(1).max(200).optional(),
  /** Legacy true requests fail closed. Review blocked edits individually. */
  override: z.boolean().optional(),
});

const RejectRunBody = z.strictObject({
  reason: z.enum(REJECTION_REASONS),
  note: z.string().max(2000).optional(),
  versions: z.record(uuid, z.number().int().nonnegative()).default({}),
});
const PublishBody = z.strictObject({
  leaveOutUnfinished: z.boolean().optional(),
  adapterType: z.enum(CMS_ADAPTER_TYPES).optional(),
  previewToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  resolvedBranch: z.string().min(1).max(255).optional(),
});
const RollbackBody = z.strictObject({ publicationId: uuid.optional() });
const PreviewQuery = z.object({ adapter: z.enum(CMS_ADAPTER_TYPES).optional() });
const HunkParams = z.object({ runId: uuid, hunkId: uuid });
const RuleParams = z.object({ ruleId: uuid });

export function reviewRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  const requireRun = async (runId: string) => {
    const [run] = await db
      .select({ id: refreshRuns.id, state: refreshRuns.state, workspaceId: refreshRuns.workspaceId })
      .from(refreshRuns)
      .where(eq(refreshRuns.id, runId));
    if (!run) throw notFound("refresh run", runId);
    return run;
  };

  app.post("/runs/:runId/hunks/:hunkId/review", async (c) => {
    const { runId, hunkId } = parseParams(c, HunkParams);
    const body = await parseJson(c, ReviewBody);
    return c.json(await reviewHunk(db, { runId, hunkId, ...body }));
  });

  app.post("/runs/:runId/bulk-approve", async (c) => {
    const { runId } = parseParams(c, RunParams);
    const body = await parseJson(c, BulkApproveBody);
    const res = await bulkApprove(db, runId, body);
    return c.json({ runId, override: body.override ?? false, ...res });
  });

  app.post("/runs/:runId/close-stale", async c => {
    const { runId } = parseParams(c, RunParams);
    const body = await parseJson(c, z.strictObject({ expectedPageHash: z.string().min(1).max(128), confirmed: z.literal(true) }));
    return c.json(await closeStaleDraft(db, runId, body.expectedPageHash));
  });

  app.post("/runs/:runId/reject", async (c) => {
    const { runId } = parseParams(c, RunParams);
    const body = await parseJson(c, RejectRunBody);
    return c.json({ runId, state: "rejected", ...(await rejectRun(db, runId, body)) });
  });

  /**
   * 202 when this request moved the run to `publishing` (a publish job is queued); 200 with
   * `alreadyPublished: true` when a publish was requested before — nothing new is started, so a duplicate request
   * can never create a second publication.
   */
  app.post("/runs/:runId/publish", async (c) => {
    const { runId } = parseParams(c, RunParams);
    const body = await parseJson(c, PublishBody);
    const engine = requireEngine(deps, "publish");
    const res = await engine.requestPublish(runId, body);
    return c.json(res, res.alreadyPublished ? 200 : 202);
  });

  /** Rolls back `publicationId`, or by default the run's latest still-published publication. Idempotent. */
  app.post("/runs/:runId/rollback", async (c) => {
    const { runId } = parseParams(c, RunParams);
    const body = await parseJson(c, RollbackBody);
    await requireRun(runId);
    const pubs = await listPublications(db, runId);
    let target = body.publicationId ? pubs.find((p) => p.id === body.publicationId) : pubs.find((p) => p.status === "published");
    if (body.publicationId && !target) throw notFound(`publication of run ${runId}`, body.publicationId);
    // Nothing live any more: repeating a rollback answers with the last one (duplicate: true), like the service does.
    target ??= pubs.find((p) => p.status === "rolled_back");
    if (!target) throw new ApiError(409, "nothing_to_rollback", `refresh run ${runId} has no published publication to roll back`);
    const outcome = await rollbackPublication(db, target.id);
    const [after] = (await listPublications(db, runId)).filter((p) => p.id === target.id);
    return c.json({ ...outcome, publication: after ? publicationOf(after) : null });
  });

  app.get("/runs/:runId/source-check", async c => {
    const { runId } = parseParams(c, RunParams);
    c.header("Cache-Control", "no-store");
    return c.json(await compareRunSource(db, runId));
  });

  app.get("/runs/:runId/preview", async (c) => {
    const { runId } = parseParams(c, RunParams);
    const { adapter } = parseQuery(c, PreviewQuery);
    await requireRun(runId);
    return c.json(await previewRun(db, runId, adapter));
  });

  app.post("/rules/:ruleId/accept", async (c) => {
    const { ruleId } = parseParams(c, RuleParams);
    return c.json(await acceptRule(db, ruleId));
  });

  app.post("/rules/:ruleId/dismiss", async (c) => {
    const { ruleId } = parseParams(c, RuleParams);
    return c.json({ rule: await dismissRule(db, ruleId) });
  });

  return app;
}
