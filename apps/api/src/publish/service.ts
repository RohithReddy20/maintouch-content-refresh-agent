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
import { failedPage, SNAPSHOT_FAILED } from "../feedback/eligibility.js";
import { RETIRED_MESSAGE } from "../feedback/facts.js";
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
import { publishedGitHubTarget, resolveGitHubTarget, type ResolvedGitHubTarget } from "../cms/github-target.js";
import { defaultWebhookUrl } from "../cms/webhook.js";
import { CmsPermanentError } from "../cms/types.js";
import { GitHubPrAdapter } from "../cms/github.js";
import { createCmsAdapter } from "../cms/index.js";
import type { CmsAdapterOptions, CmsPage, PreviewResult, PublishRequest, PublishResult } from "../cms/types.js";
import { cmsPublications, pages, pageVersions, refreshHunks, refreshRuns, runSteps, workspaces, type CmsAdapterType } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { loadReviewContext } from "../feedback/context.js";
import { invariantContextFor, type PageRow, type RefreshContext } from "../refresh/context.js";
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
    if (r.reviewStatus === "approved") {
      out.hunks.push(toHunk(r, r.editedText ?? r.proposedText));
      out.hunkIds.push(r.id);
      out.ordinals.push(r.ordinal);
    } else if (r.reviewStatus === "pending" || r.reviewStatus === "edited") out.pending++;
    else out.rejected++;
  }
  return out;
}

async function loadHunks(db: DbExecutor, runId: string): Promise<HunkRow[]> {
  return db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(refreshHunks.ordinal);
}

/** Approved hunks including signed-off edits (editedText replaces proposedText), in ordinal order. */
export async function effectiveHunks(db: DbExecutor, runId: string): Promise<EffectiveHunks> {
  const { ordinals: _ordinals, ...rest } = effectiveFromRows(await loadHunks(db, runId));
  return rest;
}

interface UnfinishedEdit {
  id: string;
  position: number;
  heading: string;
  status: "pending" | "edited";
  text: string;
}

interface Prepared {
  unfinished: UnfinishedEdit[];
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
  const { ctx, hunkRows: rows, retiredHunks, exceptions } = await loadReviewContext(db, runId);
  const { run, page } = ctx;
  const effective = effectiveFromRows(rows);
  const unfinished: UnfinishedEdit[] = [];
  rows.forEach((r, i) => {
    if (r.reviewStatus !== "pending" && r.reviewStatus !== "edited") return;
    unfinished.push({
      id: r.id, position: i + 1, heading: r.sectionHeading, status: r.reviewStatus, text: r.editedText ?? r.proposedText,
    });
  });
  const problems: string[] = [];
  const warnings: string[] = [];

  if (run.state !== "awaiting_approval" && run.state !== "publishing") {
    problems.push(`run is "${run.state}" — only awaiting_approval runs (or publishing, on resume) can be published`);
  }
  if (failedPage(page)) problems.push(SNAPSHOT_FAILED);
  if (effective.hunkIds.some(id => retiredHunks.has(id))) problems.push(RETIRED_MESSAGE);
  for (const [i, row] of rows.entries()) {
    if (row.reviewStatus !== "approved") continue;
    const exception = exceptions.get(row.id);
    if (exception?.required) problems.push(`Edit ${i + 1} needs a new sign-off on its unresolved claims. Check the current evidence.`);
    else if (exception?.receipt?.current) warnings.push(`Edit ${i + 1} has a reviewer sign-off for disputed evidence.`);
  }
  if (effective.hunks.length === 0) problems.push("no approved hunks to publish");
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
    unfinished,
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
  unfinished: UnfinishedEdit[];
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
 * Run awaiting_approval (or publishing, for resume); ≥1 approved hunk; the 6 invariants re-checked on the
 * effective set (every hunk must pass); page.contentHash === run.baseContentHash; all hunks apply cleanly.
 */
export async function publishPreconditions(db: DbExecutor, runId: string): Promise<PublishPreconditions> {
  const p = await prepare(db, runId);
  return {
    unfinished: p.unfinished,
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

/** A persisted target wins over process defaults and later workspace settings. Tests can still inject transport and credentials. */
function atTarget(opts: CmsAdapterOptions | undefined, target: ResolvedGitHubTarget | null): CmsAdapterOptions | undefined {
  return target ? { ...opts, github: { ...opts?.github, mode: target.mode, repo: target.repo ?? "",
    baseBranch: target.baseBranch ?? "", contentDir: target.contentDir } } : opts;
}

export interface AdapterSelection {
  adapterFactory?: typeof createCmsAdapter;
  adapterOptions?: CmsAdapterOptions;
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

/** Explicit read-only comparison before the first approval. The caller cannot specify a URL or repository. */
export async function compareRunSource(db: DbExecutor, runId: string) {
  const run = await getRunOr404(db, runId);
  if (run.state !== "awaiting_approval") throw new PublishError("Only drafts awaiting approval can be checked.", 409);
  const [site] = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
  const [page] = await db.select().from(pages).where(and(eq(pages.id, run.pageId), eq(pages.workspaceId, run.workspaceId)));
  if (!site || !page) throw new PublishError("The source page is unavailable.", 404);
  if (failedPage(page)) throw new PublishError(SNAPSHOT_FAILED, 409);
  if (!run.baseContentHash || run.baseContentHash !== page.contentHash) {
    throw new PublishError("The saved page no longer matches this draft. Start a fresh review.", 409);
  }
  try {
    const adapter = new GitHubPrAdapter(db, site);
    const result = await adapter.compareSource(page.path, renderSectionsMarkdown(page.h1, page.sections));
    return { ...result, checkedAt: new Date().toISOString() };
  } catch (err) {
    if (err instanceof CmsPermanentError) throw new PublishError(err.message, 409);
    throw err;
  }
}

type Destination = Pick<RefreshContext["workspace"], "webhookUrl" | "githubTarget">;

/** Bind a displayed preview to the exact revision and deployment settings. Do not put webhook secrets in a token. */
export function previewToken(key: string, site: Destination, adapter: CmsAdapterType, branch?: string, unfinished: UnfinishedEdit[] = []) {
  const target = adapter === "github_pr" ? resolveGitHubTarget(site.githubTarget) : defaultWebhookUrl(site);
  return sha256Hex(JSON.stringify([key, target, branch ?? null, unfinished]));
}

export function webhookBinding(site: Pick<Destination, "webhookUrl">, options?: CmsAdapterOptions) {
  return sha256Hex(options?.webhook?.url ?? defaultWebhookUrl(site));
}

function requireOriginalWebhook(payload: unknown, site: Destination, options?: CmsAdapterOptions) {
  const record = payload as { webhookBinding?: string; details?: { url?: string } } | null;
  const saved = record?.webhookBinding ?? (record?.details?.url && sha256Hex(record.details.url));
  if (!saved || saved !== webhookBinding(site, options)) {
    throw new PublishError(saved
      ? "The webhook destination changed. Restore the original receiver before retrying or rolling back."
      : "This older publication has no verified webhook destination. Inspect the delivery history before retrying.", 409);
  }
}

export type RunPreview = PreviewResult & {
  unfinished: UnfinishedEdit[];
  rejected: number;
  previewToken: string;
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
  if (!p.revisionHash) throw new PublishError("no approved hunks to preview", 422, { problems: p.problems });
  const type = adapterType ?? p.ctx.run.publishAdapter ?? p.ctx.workspace.cmsAdapter;
  const key = idempotencyKeyFor(runId, p.revisionHash, type);
  const pending = type === "github_pr" ? await publicationByKey(db, key) : null;
  const target = pending ? publishedGitHubTarget(pending.payload) : null;
  const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, p.ctx.workspace, type, atTarget(opts.adapterOptions, target));
  const preview = await adapter.preview(await buildRequest(db, p, key)).catch(err => {
    if (err instanceof CmsPermanentError) throw new PublishError(err.message, 409);
    throw err;
  });
  return {
    ...preview,
    unfinished: p.unfinished,
    rejected: p.effective.rejected,
    previewToken: previewToken(key, p.ctx.workspace, type, preview.resolvedBranch, p.unfinished),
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
  const request = await buildRequest(db, p, key);
  const alreadyQueued = adapterType === "github_pr" ? await publicationByKey(db, key) : null;
  const currentTarget = adapterType === "github_pr"
    ? publishedGitHubTarget(alreadyQueued?.payload) ?? resolveGitHubTarget(p.ctx.workspace.githubTarget, opts.adapterOptions?.github)
    : null;
  const basePayload = {
    revisionHash: p.revisionHash,
    hunkIds: p.effective.hunkIds,
    omittedHunkIds: p.unfinished.map(edit => edit.id),
    page: request.page,
    contentPath: p.contentPath,
    summary: request.summary,
    ...(currentTarget ? { githubTarget: currentTarget } : { webhookBinding: webhookBinding(p.ctx.workspace, opts.adapterOptions) }),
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

    // Rule acceptance takes FOR UPDATE. KEY SHARE still lets the webhook adapter initialize its secret.
    const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, locked.workspaceId)).for("key share");
    if (!workspace) throw new PublishError(`workspace ${locked.workspaceId} not found`, 404);
    // The adapter gets the root executor, not `tx`: its own logs (webhook deliveries) must survive a rollback here.
    const target = adapterType === "github_pr" ? publishedGitHubTarget(pub.payload) ?? currentTarget : null;
    const contentPath = target ? contentPathFor(request.page.path, target.contentDir) : p.contentPath;
    const req = { ...request, diff: unifiedDiff(request.before, request.after, contentPath) };
    let res: PublishResult;
    try {
      // A rule may have changed while the job waited for the run lock. Hold the profile stable through the write.
      if (adapterType === "webhook") requireOriginalWebhook(pub.payload, workspace, opts.adapterOptions);
      const latest = await prepare(tx, runId);
      if (latest.problems.length || latest.revisionHash !== p.revisionHash) {
        throw new PublishError(`publish preconditions failed: ${latest.problems.join("; ") || "revision changed"}`, 422, { problems: latest.problems });
      }
      const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, workspace, adapterType, atTarget(opts.adapterOptions, target));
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
        payload: { ...basePayload, ...(target ? { githubTarget: target } : {}), contentPath, mode: res.mode, details: withoutDiff(res.details) },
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

    let res;
    try {
      if (pub.adapterType === "webhook") requireOriginalWebhook(pub.payload, workspace, opts.adapterOptions);
      const target = pub.adapterType === "github_pr" ? publishedGitHubTarget(pub.payload) : null;
      const adapter = (opts.adapterFactory ?? createCmsAdapter)(db, workspace, pub.adapterType, atTarget(opts.adapterOptions, target));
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
    // A local revert or a closed, unmerged PR is definitive. A revert PR or webhook receipt is not.
    if (pub.publishedAt && (res.details.revertSha || res.details.action === "closed_unmerged_pr")) {
      const [previous] = await tx.select({ at: cmsPublications.publishedAt }).from(cmsPublications)
        .where(and(eq(cmsPublications.pageId, page.id), eq(cmsPublications.status, "published")))
        .orderBy(desc(cmsPublications.publishedAt)).limit(1);
      await tx.update(pages).set({ lastPublishedAt: previous?.at ?? null })
        .where(and(eq(pages.id, page.id), eq(pages.lastPublishedAt, pub.publishedAt)));
    }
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
