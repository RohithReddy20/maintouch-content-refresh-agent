/**
 * Publish service (spec §2.2 idempotency + version history + one-click rollback, §2.7 CmsAdapter).
 *
 * Documents: "before" = renderSectionsMarkdown(page.h1, page.sections) (the crawl snapshot the hunks were drafted
 * against) and "after" = the same render of applyHunks(page.sections, effectiveHunks). `pages.markdown` /
 * `contentHash` are never modified — they mirror the live crawl of the external site.
 *
 * Exactly-once publishing:
 *   1. `INSERT cms_publications … ON CONFLICT (idempotency_key) DO NOTHING` — the unique key is the last line of
 *      defence; the key is `${runId}:${revisionHash}:${adapterType}`.
 *   2. One transaction locks the run row, then the publication row (`FOR NO KEY UPDATE`), and only then calls the
 *      adapter. A concurrent publisher blocks on the run lock and, once it gets it, sees `published` and returns
 *      `duplicate: true` without touching the adapter. A crashed publisher's lock dies with its connection, so a
 *      resumed attempt re-calls the (idempotent) adapter and finishes.
 *   3. On success the same transaction writes the publication (published + externalRef/diff/payload), the
 *      `pre_publish` (n+1) and `publish` (n+2) page_versions snapshots, `pages.last_published_at` (cooldown),
 *      `run.revisionHash`, the `publishing → published` transition and the `publication` event (sent on commit).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  applyHunks,
  checkInvariants,
  renderSectionsMarkdown,
  revisionHash as computeRevisionHash,
  sha256Hex,
  unifiedDiff,
  type InvariantReport,
  type RefreshHunk,
} from "@maintouch/shared";
import { contentPathFor } from "../cms/document.js";
import { createCmsAdapter } from "../cms/index.js";
import type { CmsAdapterOptions, CmsPage, PreviewResult, PublishRequest, PublishResult } from "../cms/types.js";
import { cmsPublications, pages, pageVersions, refreshHunks, refreshRuns, runSteps, workspaces, type CmsAdapterType } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { invariantContextFor, loadRefreshContext, type PageRow, type RefreshContext } from "../refresh/context.js";
import { errorText, NonRetryableError, transition, type DbExecutor, type RefreshRunRow } from "../refresh/state-machine.js";

export type PublicationRow = typeof cmsPublications.$inferSelect;
type HunkRow = typeof refreshHunks.$inferSelect;

/** Non-retryable publish/rollback refusal with an HTTP-ish status for the API layer. */
export class PublishError extends NonRetryableError {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function idempotencyKeyFor(runId: string, revisionHash: string, adapterType: CmsAdapterType): string {
  return `${runId}:${revisionHash}:${adapterType}`;
}

/* ------------------------------------------------------------------ */
/* Effective hunks + preconditions                                     */
/* ------------------------------------------------------------------ */

export interface EffectiveHunks {
  hunks: RefreshHunk[];
  hunkIds: string[];
  pending: number;
  rejected: number;
}

function toHunk(r: HunkRow, proposedText: string): RefreshHunk {
  return {
    sectionHeading: r.sectionHeading,
    anchor: r.anchor,
    changeType: r.changeType,
    originalText: r.originalText,
    proposedText,
    rationale: r.rationale,
    evidenceSignals: r.evidenceSignals,
    citedUrls: r.citedUrls,
    riskLevel: r.riskLevel,
  };
}

function effectiveFromRows(rows: HunkRow[]): EffectiveHunks & { ordinals: number[] } {
  const out: EffectiveHunks & { ordinals: number[] } = { hunks: [], hunkIds: [], ordinals: [], pending: 0, rejected: 0 };
  for (const r of rows) {
    if (r.reviewStatus === "approved" || r.reviewStatus === "edited") {
      out.hunks.push(toHunk(r, r.reviewStatus === "edited" && r.editedText !== null ? r.editedText : r.proposedText));
      out.hunkIds.push(r.id);
      out.ordinals.push(r.ordinal);
    } else if (r.reviewStatus === "pending") out.pending++;
    else out.rejected++;
  }
  return out;
}

async function loadHunks(db: DbExecutor, runId: string): Promise<HunkRow[]> {
  return db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(refreshHunks.ordinal);
}

/** Approved hunks + edited hunks (editedText replaces proposedText), in ordinal order. */
export async function effectiveHunks(db: DbExecutor, runId: string): Promise<EffectiveHunks> {
  const { ordinals: _ordinals, ...rest } = effectiveFromRows(await loadHunks(db, runId));
  return rest;
}

interface Prepared {
  ctx: RefreshContext;
  effective: EffectiveHunks & { ordinals: number[] };
  problems: string[];
  warnings: string[];
  revisionHash: string | null;
  before: string;
  after: string;
  contentPath: string;
  diff: string;
  invariantReport: InvariantReport | null;
}

async function getRunOr404(db: DbExecutor, runId: string): Promise<RefreshRunRow> {
  const [run] = await db.select().from(refreshRuns).where(eq(refreshRuns.id, runId));
  if (!run) throw new PublishError(`refresh run ${runId} not found`, 404);
  return run;
}

async function prepare(db: DbExecutor, runId: string): Promise<Prepared> {
  await getRunOr404(db, runId);
  const ctx = await loadRefreshContext(db, runId);
  const { run, page } = ctx;
  const effective = effectiveFromRows(await loadHunks(db, runId));
  const problems: string[] = [];
  const warnings: string[] = [];

  if (run.state !== "awaiting_approval" && run.state !== "publishing") {
    problems.push(`run is "${run.state}" — only awaiting_approval runs (or publishing, on resume) can be published`);
  }
  if (effective.hunks.length === 0) problems.push("no approved or edited hunks to publish");
  if (!run.baseContentHash) {
    problems.push("run has no base snapshot hash (it never completed its crawl step)");
  } else if (run.baseContentHash !== page.contentHash) {
    problems.push(
      `stale snapshot: the page changed since the hunks were drafted (base ${run.baseContentHash.slice(0, 12)}…, ` +
        `now ${page.contentHash.slice(0, 12)}…) — re-run the refresh`,
    );
  }

  const before = renderSectionsMarkdown(page.h1, page.sections);
  let after = before;
  let revisionHash: string | null = null;
  let invariantReport: InvariantReport | null = null;
  if (effective.hunks.length > 0) {
    const label = (i: number) => `hunk #${effective.ordinals[i] ?? i}`;
    const applied = applyHunks(page.sections, effective.hunks);
    for (const e of applied.errors) problems.push(`${label(e.hunkIndex)} does not apply cleanly (${e.reason}): ${e.detail}`);
    invariantReport = checkInvariants(invariantContextFor(ctx, effective.hunks));
    for (const c of invariantReport.checks) {
      if (c.passed) continue;
      if (c.offendingHunks.length > 0) {
        problems.push(`invariant ${c.id} failed for ${c.offendingHunks.map(label).join(", ")}: ${c.details}`);
      } else {
        // Pre-existing page issue (e.g. canonical mismatch) — not introduced by any hunk, so it does not block.
        warnings.push(`invariant ${c.id} (page-level, no hunk blamed): ${c.details}`);
      }
    }
    after = renderSectionsMarkdown(page.h1, applied.sections);
    if (after === before) problems.push("the effective hunks do not change the document");
    revisionHash = computeRevisionHash(effective.hunks);
  }
  const contentPath = contentPathFor(page.path);
  return {
    ctx,
    effective,
    problems,
    warnings,
    revisionHash,
    before,
    after,
    contentPath,
    diff: unifiedDiff(before, after, contentPath),
    invariantReport,
  };
}

export interface PublishPreconditions {
  ok: boolean;
  problems: string[];
  /** Non-blocking findings (page-level invariant issues no hunk introduced). */
  warnings: string[];
  revisionHash: string | null;
  approved: number;
  pending: number;
  rejected: number;
}

/**
 * Run awaiting_approval (or publishing, for resume); ≥1 approved/edited hunk; the 6 invariants re-checked on the
 * effective set (every hunk must pass); page.contentHash === run.baseContentHash; all hunks apply cleanly.
 */
export async function publishPreconditions(db: DbExecutor, runId: string): Promise<PublishPreconditions> {
  const p = await prepare(db, runId);
  return {
    ok: p.problems.length === 0,
    problems: p.problems,
    warnings: p.warnings,
    revisionHash: p.revisionHash,
    approved: p.effective.hunks.length,
    pending: p.effective.pending,
    rejected: p.effective.rejected,
  };
}

/* ------------------------------------------------------------------ */
/* Request building                                                    */
/* ------------------------------------------------------------------ */

export function cmsPageOf(page: Pick<PageRow, "id" | "url" | "path" | "title" | "h1">): CmsPage {
  return { pageId: page.id, url: page.url, path: page.path, title: page.title, h1: page.h1 };
}

async function draftSummary(db: DbExecutor, runId: string): Promise<string | null> {
  const [row] = await db
    .select({ output: runSteps.output })
    .from(runSteps)
    .where(and(eq(runSteps.refreshRunId, runId), eq(runSteps.step, "drafting"), eq(runSteps.status, "succeeded")))
    .orderBy(desc(runSteps.startedAt))
    .limit(1);
  const summary = (row?.output as { summary?: unknown } | null | undefined)?.summary;
  return typeof summary === "string" && summary.trim() ? summary.trim() : null;
}

async function buildRequest(db: DbExecutor, p: Prepared, idempotencyKey: string): Promise<PublishRequest> {
  const { run, page } = p.ctx;
  const n = p.effective.hunks.length;
  const summary =
    (await draftSummary(db, run.id)) ??
    `${n} surgical edit(s) to ${page.path} (${[...new Set(p.effective.hunks.map((h) => h.changeType))].join(", ")})`;
  return {
    workspaceId: run.workspaceId,
    runId: run.id,
    idempotencyKey,
    revisionHash: p.revisionHash!,
    page: cmsPageOf(page),
    before: p.before,
    after: p.after,
    diff: p.diff,
    hunks: p.effective.hunks,
    summary,
  };
}

export interface AdapterSelection {
  adapterFactory?: typeof createCmsAdapter;
  adapterOptions?: CmsAdapterOptions;
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

export type RunPreview = PreviewResult & {
  revisionHash: string;
  idempotencyKey: string;
  ok: boolean;
  problems: string[];
  warnings: string[];
  approved: number;
  pending: number;
};

/** Adapter preview of the effective hunk set (no side effects on the CMS). Problems are reported, not thrown. */
export async function previewRun(
  db: DbExecutor,
  runId: string,
  adapterType?: CmsAdapterType,
  opts: AdapterSelection = {},
): Promise<RunPreview> {
  const p = await prepare(db, runId);
  if (!p.revisionHash) throw new PublishError("no approved or edited hunks to preview", 422, { problems: p.problems });
  const type = adapterType ?? p.ctx.run.publishAdapter ?? p.ctx.workspace.cmsAdapter;
  const key = idempotencyKeyFor(runId, p.revisionHash, type);
  const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, p.ctx.workspace, type, opts.adapterOptions);
  const preview = await adapter.preview(await buildRequest(db, p, key));
  return {
    ...preview,
    revisionHash: p.revisionHash,
    idempotencyKey: key,
    ok: p.problems.length === 0,
    problems: p.problems,
    warnings: p.warnings,
    approved: p.effective.hunks.length,
    pending: p.effective.pending,
  };
}

/* ------------------------------------------------------------------ */
/* Publish                                                             */
/* ------------------------------------------------------------------ */

export interface PublishOutcome {
  publicationId: string;
  idempotencyKey: string;
  duplicate: boolean;
  externalRef: string | null;
  adapterType: CmsAdapterType;
  diff: string;
  status: PublicationRow["status"];
}

export interface PublishRunOptions extends AdapterSelection {
  adapterType: CmsAdapterType;
}

function outcomeOf(pub: PublicationRow, duplicate: boolean): PublishOutcome {
  return {
    publicationId: pub.id,
    idempotencyKey: pub.idempotencyKey,
    duplicate,
    externalRef: pub.externalRef,
    adapterType: pub.adapterType,
    diff: pub.diff ?? "",
    status: pub.status,
  };
}

async function publicationByKey(db: DbExecutor, key: string): Promise<PublicationRow | null> {
  const [row] = await db.select().from(cmsPublications).where(eq(cmsPublications.idempotencyKey, key));
  return row ?? null;
}

function withoutDiff(details: Record<string, unknown>): Record<string, unknown> {
  const { diff: _diff, ...rest } = details;
  return rest;
}

/** Insert the pre_publish (n+1) + publish (n+2) — or a single rollback (n+1) — snapshots under a page row lock. */
async function insertVersions(
  tx: DbExecutor,
  pageId: string,
  rows: { markdown: string; source: "pre_publish" | "publish" | "rollback" }[],
  refs: { refreshRunId: string; cmsPublicationId: string },
): Promise<number[]> {
  await tx.select({ id: pages.id }).from(pages).where(eq(pages.id, pageId)).for("no key update");
  const [cur] = await tx
    .select({ v: sql<number>`coalesce(max(${pageVersions.version}), 0)::int` })
    .from(pageVersions)
    .where(eq(pageVersions.pageId, pageId));
  const base = Number(cur?.v ?? 0);
  const versions = rows.map((_, i) => base + i + 1);
  await tx.insert(pageVersions).values(
    rows.map((r, i) => ({
      pageId,
      version: versions[i]!,
      markdown: r.markdown,
      contentHash: sha256Hex(r.markdown),
      source: r.source,
      refreshRunId: refs.refreshRunId,
      cmsPublicationId: refs.cmsPublicationId,
    })),
  );
  return versions;
}

/**
 * Publishes the effective hunk set of a run in state `publishing` and moves it to `published` (see module doc).
 * Already published with this key → `duplicate: true`, the adapter is not called again.
 */
export async function publishRun(db: DbExecutor, runId: string, opts: PublishRunOptions): Promise<PublishOutcome> {
  const adapterType = opts.adapterType;
  const run = await getRunOr404(db, runId);

  if (run.state === "published") {
    const own = run.revisionHash ? await publicationByKey(db, idempotencyKeyFor(runId, run.revisionHash, adapterType)) : null;
    if (own && (own.status === "published" || own.status === "rolled_back")) return outcomeOf(own, true);
    const [other] = await db
      .select()
      .from(cmsPublications)
      .where(and(eq(cmsPublications.refreshRunId, runId), inArray(cmsPublications.status, ["published", "rolled_back"])))
      .orderBy(desc(cmsPublications.publishedAt))
      .limit(1);
    throw new PublishError(
      other
        ? `run ${runId} was already published via ${other.adapterType} (${other.idempotencyKey})`
        : `run ${runId} is published but has no publication record`,
      409,
    );
  }
  if (run.state !== "publishing") {
    throw new PublishError(`run ${runId} is "${run.state}"; publishRun requires state "publishing"`, 409);
  }

  const p = await prepare(db, runId);
  if (p.problems.length > 0 || !p.revisionHash) {
    throw new PublishError(`publish preconditions failed: ${p.problems.join("; ")}`, 422, { problems: p.problems });
  }
  const key = idempotencyKeyFor(runId, p.revisionHash, adapterType);
  const req = await buildRequest(db, p, key);
  const basePayload = {
    revisionHash: p.revisionHash,
    hunkIds: p.effective.hunkIds,
    page: req.page,
    contentPath: p.contentPath,
    summary: req.summary,
  };

  await db
    .insert(cmsPublications)
    .values({
      refreshRunId: runId,
      pageId: p.ctx.page.id,
      adapterType,
      idempotencyKey: key,
      revisionHash: p.revisionHash,
      status: "pending",
      diff: p.diff,
      payload: basePayload,
    })
    .onConflictDoNothing({ target: cmsPublications.idempotencyKey });

  type TxResult =
    | { kind: "published" | "duplicate"; pub: PublicationRow }
    | { kind: "failed"; error: unknown }
    | { kind: "superseded"; message: string };

  const result = await db.transaction(async (tx): Promise<TxResult> => {
    // Run lock first: serializes every publisher of this run, whatever adapter/key it uses.
    const [locked] = await tx.select().from(refreshRuns).where(eq(refreshRuns.id, runId)).for("no key update");
    const [pub] = await tx.select().from(cmsPublications).where(eq(cmsPublications.idempotencyKey, key)).for("no key update");
    if (!locked || !pub) throw new Error(`publication ${key} or its run disappeared`);

    if (pub.status === "published" || pub.status === "rolled_back") {
      if (locked.state === "publishing") {
        await transition(tx, runId, "publishing", "published", { revisionHash: pub.revisionHash });
      }
      return { kind: "duplicate", pub };
    }
    if (locked.state !== "publishing") {
      const message = `run ${runId} moved to "${locked.state}" before this publish could start`;
      await tx.update(cmsPublications).set({ status: "failed", error: `superseded: ${message}` }).where(eq(cmsPublications.id, pub.id));
      return { kind: "superseded", message };
    }

    const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, locked.workspaceId));
    if (!workspace) throw new PublishError(`workspace ${locked.workspaceId} not found`, 404);
    // The adapter gets the root executor, not `tx`: its own logs (webhook deliveries) must survive a rollback here.
    const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, workspace, adapterType, opts.adapterOptions);
    let res: PublishResult;
    try {
      res = await adapter.publish(req);
    } catch (error) {
      await tx
        .update(cmsPublications)
        .set({ status: "failed", error: errorText(error) })
        .where(eq(cmsPublications.id, pub.id));
      await emitEvent(tx, { type: "publication", workspaceId: locked.workspaceId, runId, publicationId: pub.id, status: "failed", adapterType });
      return { kind: "failed", error };
    }

    const now = new Date();
    const diff = typeof res.details.diff === "string" && res.details.diff ? res.details.diff : req.diff;
    const [updated] = await tx
      .update(cmsPublications)
      .set({
        status: "published",
        externalRef: res.externalRef,
        diff,
        payload: { ...basePayload, mode: res.mode, details: withoutDiff(res.details) },
        error: null,
        publishedAt: now,
      })
      .where(eq(cmsPublications.id, pub.id))
      .returning();
    await insertVersions(
      tx,
      p.ctx.page.id,
      [
        { markdown: p.before, source: "pre_publish" },
        { markdown: p.after, source: "publish" },
      ],
      { refreshRunId: runId, cmsPublicationId: pub.id },
    );
    await tx.update(pages).set({ lastPublishedAt: now }).where(eq(pages.id, p.ctx.page.id));
    await transition(tx, runId, "publishing", "published", { revisionHash: p.revisionHash });
    await emitEvent(tx, { type: "publication", workspaceId: locked.workspaceId, runId, publicationId: pub.id, status: "published", adapterType });
    return { kind: "published", pub: updated! };
  });

  if (result.kind === "failed") throw result.error;
  if (result.kind === "superseded") throw new PublishError(result.message, 409);
  return outcomeOf(result.pub, result.kind === "duplicate");
}

/* ------------------------------------------------------------------ */
/* Rollback                                                            */
/* ------------------------------------------------------------------ */

export interface RollbackOutcome {
  publicationId: string;
  runId: string;
  idempotencyKey: string;
  adapterType: CmsAdapterType;
  status: "rolled_back";
  rollbackRef: string | null;
  /** true = it was already rolled back; the adapter was not called. */
  duplicate: boolean;
  /** page_versions.version of the "rollback" snapshot (null when unknown for a duplicate). */
  rollbackVersion: number | null;
}

async function rollbackVersionOf(db: DbExecutor, publicationId: string): Promise<number | null> {
  const [v] = await db
    .select({ version: pageVersions.version })
    .from(pageVersions)
    .where(and(eq(pageVersions.cmsPublicationId, publicationId), eq(pageVersions.source, "rollback")))
    .orderBy(desc(pageVersions.version))
    .limit(1);
  return v?.version ?? null;
}

function rollbackOutcome(pub: PublicationRow, duplicate: boolean, rollbackVersion: number | null): RollbackOutcome {
  return {
    publicationId: pub.id,
    runId: pub.refreshRunId,
    idempotencyKey: pub.idempotencyKey,
    adapterType: pub.adapterType,
    status: "rolled_back",
    rollbackRef: pub.rollbackRef,
    duplicate,
    rollbackVersion,
  };
}

/**
 * One-click rollback. Idempotent: an already rolled-back publication is returned as is (`duplicate: true`).
 * adapter.rollback → one tx: status rolled_back + rollbackRef + rolledBackAt, a "rollback" page_versions snapshot
 * (= the pre_publish markdown), event "rollback". The run stays "published".
 */
export async function rollbackPublication(db: DbExecutor, publicationId: string, opts: AdapterSelection = {}): Promise<RollbackOutcome> {
  const [initial] = await db.select().from(cmsPublications).where(eq(cmsPublications.id, publicationId));
  if (!initial) throw new PublishError(`publication ${publicationId} not found`, 404);
  if (initial.status === "rolled_back") return rollbackOutcome(initial, true, await rollbackVersionOf(db, initial.id));
  if (initial.status !== "published") {
    throw new PublishError(`publication ${publicationId} is "${initial.status}"; only published publications can be rolled back`, 409);
  }

  type TxResult = { kind: "rolled_back" | "duplicate"; pub: PublicationRow; version: number | null } | { kind: "failed"; error: unknown };
  const result = await db.transaction(async (tx): Promise<TxResult> => {
    const [pub] = await tx.select().from(cmsPublications).where(eq(cmsPublications.id, publicationId)).for("no key update");
    if (!pub) throw new PublishError(`publication ${publicationId} not found`, 404);
    if (pub.status === "rolled_back") return { kind: "duplicate", pub, version: await rollbackVersionOf(tx, pub.id) };
    if (pub.status !== "published") {
      throw new PublishError(`publication ${publicationId} is "${pub.status}"; only published publications can be rolled back`, 409);
    }
    const [run] = await tx.select().from(refreshRuns).where(eq(refreshRuns.id, pub.refreshRunId));
    const [page] = await tx.select().from(pages).where(eq(pages.id, pub.pageId));
    const [workspace] = run ? await tx.select().from(workspaces).where(eq(workspaces.id, run.workspaceId)) : [];
    if (!run || !page || !workspace) throw new PublishError(`run/page/workspace of publication ${publicationId} not found`, 404);
    const snaps = await tx
      .select({ source: pageVersions.source, markdown: pageVersions.markdown })
      .from(pageVersions)
      .where(eq(pageVersions.cmsPublicationId, pub.id));
    const before = snaps.find((s) => s.source === "pre_publish")?.markdown;
    const after = snaps.find((s) => s.source === "publish")?.markdown;
    if (before === undefined || after === undefined) {
      throw new PublishError(`publication ${publicationId} has no pre_publish/publish snapshots to roll back to`, 409);
    }

    const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, workspace, pub.adapterType, opts.adapterOptions);
    let res;
    try {
      res = await adapter.rollback({
        workspaceId: run.workspaceId,
        runId: run.id,
        idempotencyKey: pub.idempotencyKey,
        page: cmsPageOf(page),
        publication: { id: pub.id, externalRef: pub.externalRef, payload: pub.payload },
        before,
        after,
      });
    } catch (error) {
      await tx.update(cmsPublications).set({ error: `rollback failed: ${errorText(error)}` }).where(eq(cmsPublications.id, pub.id));
      await emitEvent(tx, { type: "rollback", workspaceId: run.workspaceId, runId: run.id, publicationId: pub.id, status: "failed", adapterType: pub.adapterType });
      return { kind: "failed", error };
    }

    const payload = pub.payload && typeof pub.payload === "object" ? (pub.payload as Record<string, unknown>) : {};
    const [updated] = await tx
      .update(cmsPublications)
      .set({
        status: "rolled_back",
        rollbackRef: res.rollbackRef,
        rolledBackAt: new Date(),
        error: null,
        payload: { ...payload, rollback: withoutDiff(res.details) },
      })
      .where(eq(cmsPublications.id, pub.id))
      .returning();
    const [version] = await insertVersions(tx, page.id, [{ markdown: before, source: "rollback" }], {
      refreshRunId: run.id,
      cmsPublicationId: pub.id,
    });
    await emitEvent(tx, { type: "rollback", workspaceId: run.workspaceId, runId: run.id, publicationId: pub.id, status: "rolled_back", adapterType: pub.adapterType });
    return { kind: "rolled_back", pub: updated!, version: version ?? null };
  });

  if (result.kind === "failed") throw result.error;
  return rollbackOutcome(result.pub, result.kind === "duplicate", result.version);
}

/** Publications of a run, newest first (API convenience). */
export async function listPublications(db: DbExecutor, runId: string): Promise<PublicationRow[]> {
  return db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId)).orderBy(desc(cmsPublications.createdAt));
}
