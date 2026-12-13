/**
 * Disposable clones of the seeded maintouch.com workspace, by SQL copy: the seeded rows are only ever READ, every write
 * creates new rows. Shared by `m2-smoke.ts`, the `e2e:workspace` CLI and the Playwright global setup/teardown in
 * `apps/web/e2e`.
 *
 * - `createClone` copies pages, brand profiles + facts and GSC rows; with `withRuns` (the default) also page versions,
 *   AEO prompts + probe runs, and every refresh run with its steps, hunks, sign-offs, claim verifications, eval cases, judge
 *   outputs (eval_runs) and cost-ledger rows. Every id is re-minted and every FK (and every id embedded in jsonb) is
 *   remapped. New ids keep the old ids' relative order, so `order by …, id` tie-breaks read the same in both.
 * - `deleteClone` deletes a clone and its content mirror (`.data/content-mirror/<id>`); refuses non-clones.
 * - `snapshot` / `diffSnapshots` hash every row of every table a workspace owns (byte-identity check).
 * - `verifyCloneRuns` diffs `GET /api/runs/:id` of each seeded run against its clone over HTTP.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { eq, inArray, like, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { DEFAULT_MIRROR_ROOT, mirrorPaths } from "../../cms/github.js";
import { getDb, getPool, type Db } from "../../db/client.js";
import {
  aeoProbeRuns,
  aeoPrompts,
  brandFacts,
  brandProfiles,
  claimVerifications,
  evalCases,
  evalRuns,
  gscMetrics,
  llmCostLedger,
  offerReviews,
  pages,
  pageVersions,
  refreshHunks,
  refreshRuns,
  reviewExceptions,
  runSteps,
  workspaces,
} from "../../db/schema.js";
import { loadReviewContext } from "../../feedback/context.js";

export const SEEDED_SITE_URL = "https://maintouch.com";
/** `site_url` query marker per clone kind; `deleteClone` only deletes workspaces that carry one. */
export const CLONE_MARKERS = { "m2-smoke": "m2-smoke", e2e: "e2e-clone" } as const;
export type CloneLabel = keyof typeof CLONE_MARKERS;

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

export async function seededWorkspaceId(db: Db = getDb()): Promise<string> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.siteUrl, SEEDED_SITE_URL));
  assert(row, `seeded workspace ${SEEDED_SITE_URL} not found (run M1 first)`);
  return row.id;
}

export function isCloneSiteUrl(siteUrl: string): boolean {
  try {
    const u = new URL(siteUrl);
    return Object.values(CLONE_MARKERS).some((m) => u.searchParams.has(m));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Id remapping                                                        */
/* ------------------------------------------------------------------ */

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

class IdMap {
  readonly #map = new Map<string, string>();

  /** Mint new ids for `oldIds` in the same relative (byte) order as the old ones. */
  assign(oldIds: Iterable<string>): void {
    const olds = [...new Set([...oldIds].map((s) => s.toLowerCase()))].filter((id) => !this.#map.has(id)).sort();
    const fresh = olds.map(() => randomUUID()).sort();
    olds.forEach((o, i) => this.#map.set(o, fresh[i]!));
  }

  set(oldId: string, newId: string): void {
    this.#map.set(oldId.toLowerCase(), newId);
  }

  /** A required FK: the target must have been copied. */
  need(oldId: string, what: string): string {
    const v = this.#map.get(oldId.toLowerCase());
    assert(v, `clone: ${what} ${oldId} was not copied (dangling reference to the seeded workspace)`);
    return v;
  }

  /** A nullable FK: null stays null, anything else must have been copied. */
  nullable(oldId: string | null, what: string): string | null {
    return oldId === null ? null : this.need(oldId, what);
  }

  /** A plain (non-FK) id pointer: remapped when known, kept otherwise. */
  soft(oldId: string | null): string | null {
    return oldId === null ? null : (this.#map.get(oldId.toLowerCase()) ?? oldId);
  }

  /** Remap every known id embedded anywhere in a jsonb/text value (Dates and other scalars pass through). */
  deep<T>(value: T): T {
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") return v.replace(UUID_G, (m) => this.#map.get(m.toLowerCase()) ?? m);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object" && !(v instanceof Date)) {
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      }
      return v;
    };
    return walk(value) as T;
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function insertAll<T extends PgTable>(tx: Tx, table: T, rows: T["$inferInsert"][], chunk = 500): Promise<number> {
  for (let i = 0; i < rows.length; i += chunk) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle's generic insert typing
    await tx.insert(table).values(rows.slice(i, i + chunk) as any);
  }
  return rows.length;
}

/* ------------------------------------------------------------------ */
/* Create                                                              */
/* ------------------------------------------------------------------ */

export interface CloneOptions {
  /** Marker in the clone's site_url / name. Default "e2e". */
  label?: CloneLabel;
  /** Also copy runs (and everything their detail/review/publish reads) + page versions + AEO. Default true. */
  withRuns?: boolean;
}

export interface CloneResult {
  id: string;
  name: string;
  siteUrl: string;
  pageIdByUrl: Map<string, string>;
  /** Active brand profile of the clone. */
  profileId: string;
  facts: number;
  gscRows: number;
  /** seeded run id → clone run id. */
  runIdMap: Map<string, string>;
  runIds: string[];
  awaitingRunIds: string[];
  /** Rows written per table. */
  counts: Record<string, number>;
}

/** Tables a clone does not copy. Creating a run-carrying clone fails loudly if the source has rows in them. */
const UNCOPIED_TABLES_SQL: Record<string, string> = {
  proposed_rules: "select count(*)::int as n from proposed_rules where workspace_id = $1",
  cms_publications: "select count(*)::int as n from cms_publications c join refresh_runs r on r.id = c.refresh_run_id where r.workspace_id = $1",
  webhook_deliveries: "select count(*)::int as n from webhook_deliveries where workspace_id = $1",
  eval_suite_runs: "select count(*)::int as n from eval_suite_runs where workspace_id = $1",
};

export async function createClone(sourceId: string, opts: CloneOptions = {}): Promise<CloneResult> {
  const label = opts.label ?? "e2e";
  const withRuns = opts.withRuns ?? true;
  const db = getDb();
  const ts = Date.now();
  const marker = `${ts}-${randomUUID().slice(0, 8)}`;

  if (withRuns) {
    for (const [table, text] of Object.entries(UNCOPIED_TABLES_SQL)) {
      const { rows } = await getPool().query<{ n: number }>(text, [sourceId]);
      assert((rows[0]?.n ?? 0) === 0, `clone: source workspace has ${rows[0]?.n} ${table} row(s), which createClone does not copy yet`);
    }
  }

  return db.transaction(async (tx) => {
    const ids = new IdMap();
    const counts: Record<string, number> = {};

    const [src] = await tx.select().from(workspaces).where(eq(workspaces.id, sourceId));
    assert(src, `source workspace ${sourceId} not found`);
    const srcOrigin = new URL(src.siteUrl);
    const siteUrl = `${srcOrigin.origin}/?${CLONE_MARKERS[label]}=${marker}`;
    const name = `${srcOrigin.host} (${label} clone ${new Date(ts).toISOString()})`;
    const cloneId = randomUUID();
    ids.set(sourceId, cloneId);
    // Settings copied; secrets, GSC OAuth state and the schedule are not (fixture replay, local git mirror, no cron).
    await tx.insert(workspaces).values({
      id: cloneId,
      name,
      siteUrl,
      sitemapUrl: src.sitemapUrl,
      cooldownDays: src.cooldownDays,
      diffBudget: src.diffBudget,
      gscMode: "fixture_replay",
      lastCrawlAt: src.lastCrawlAt,
      cmsAdapter: "github_pr",
      scheduleEnabled: false,
      scheduleCron: src.scheduleCron,
      scheduleMaxRuns: src.scheduleMaxRuns,
    });
    counts.workspaces = 1;

    // Pages
    const srcPages = await tx.select().from(pages).where(eq(pages.workspaceId, sourceId));
    ids.assign(srcPages.map((p) => p.id));
    counts.pages = await insertAll(
      tx,
      pages,
      srcPages.map((p) => ({ ...p, id: ids.need(p.id, "page"), workspaceId: cloneId })),
      50,
    );
    const reviews = await tx.select().from(offerReviews).where(inArray(offerReviews.pageId, srcPages.map(p => p.id)));
    counts.offer_reviews = await insertAll(tx, offerReviews, reviews.map(review => ({
      ...review, id: randomUUID(), pageId: ids.need(review.pageId, "reviewed page"),
    })));
    const pageIdByUrl = new Map(srcPages.map((p) => [p.url, ids.need(p.id, "page")]));

    // Brand profiles (all versions) + their facts
    const srcProfiles = await tx.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, sourceId));
    assert(srcProfiles.some((p) => p.active), "source workspace has no active brand profile");
    ids.assign(srcProfiles.map((p) => p.id));
    const srcFacts = await tx.select().from(brandFacts).where(eq(brandFacts.workspaceId, sourceId));
    ids.assign(srcFacts.map((f) => f.id));
    counts.brand_profiles = await insertAll(
      tx,
      brandProfiles,
      srcProfiles.map((p) => ({
        ...ids.deep(p),
        id: ids.need(p.id, "brand profile"),
        workspaceId: cloneId,
        factsProfileId: ids.nullable(p.factsProfileId, "facts profile"),
      })),
    );
    counts.brand_facts = await insertAll(
      tx,
      brandFacts,
      srcFacts.map((f) => ({
        ...f,
        id: ids.need(f.id, "brand fact"),
        workspaceId: cloneId,
        brandProfileId: ids.need(f.brandProfileId, "brand profile"),
        sourcePageId: ids.need(f.sourcePageId, "fact source page"),
      })),
    );

    // GSC rows (fresh ids: nothing references them)
    const srcGsc = await tx.select().from(gscMetrics).where(eq(gscMetrics.workspaceId, sourceId));
    counts.gsc_metrics = await insertAll(
      tx,
      gscMetrics,
      srcGsc.map((g) => ({ ...g, id: randomUUID(), workspaceId: cloneId, pageId: ids.need(g.pageId, "GSC page") })),
      1000,
    );

    const activeProfile = srcProfiles.filter((p) => p.active).sort((a, b) => b.version - a.version)[0]!;
    const result: CloneResult = {
      id: cloneId,
      name,
      siteUrl,
      pageIdByUrl,
      profileId: ids.need(activeProfile.id, "brand profile"),
      facts: srcFacts.length,
      gscRows: srcGsc.length,
      runIdMap: new Map(),
      runIds: [],
      awaitingRunIds: [],
      counts,
    };
    if (!withRuns) return result;

    // Page versions (rollback targets; the run detail lists them)
    const srcPageIds = srcPages.map((p) => p.id);
    const srcVersions = srcPageIds.length ? await tx.select().from(pageVersions).where(inArray(pageVersions.pageId, srcPageIds)) : [];

    // AEO prompts + probe runs (batch ids re-minted too; run priority breakdowns point at prompt ids)
    const srcPrompts = await tx.select().from(aeoPrompts).where(eq(aeoPrompts.workspaceId, sourceId));
    const srcProbes = await tx.select().from(aeoProbeRuns).where(eq(aeoProbeRuns.workspaceId, sourceId));
    ids.assign(srcPrompts.map((p) => p.id));
    ids.assign(srcProbes.map((p) => p.id));
    ids.assign(srcProbes.map((p) => p.batchId));

    // Runs and everything hanging off them
    const srcRuns = await tx.select().from(refreshRuns).where(eq(refreshRuns.workspaceId, sourceId));
    const runIdList = srcRuns.map((r) => r.id);
    // One client per transaction: queries run one after another.
    const srcSteps = runIdList.length ? await tx.select().from(runSteps).where(inArray(runSteps.refreshRunId, runIdList)) : [];
    const srcHunks = runIdList.length ? await tx.select().from(refreshHunks).where(inArray(refreshHunks.refreshRunId, runIdList)) : [];
    const srcClaims = runIdList.length
      ? await tx.select().from(claimVerifications).where(inArray(claimVerifications.refreshRunId, runIdList))
      : [];
    const srcEvalCases = await tx.select().from(evalCases).where(eq(evalCases.workspaceId, sourceId));
    const srcEvalRuns = await tx.select().from(evalRuns).where(eq(evalRuns.workspaceId, sourceId));
    const srcLedger = await tx.select().from(llmCostLedger).where(eq(llmCostLedger.workspaceId, sourceId));
    ids.assign(srcVersions.map((v) => v.id));
    ids.assign(runIdList);
    ids.assign(srcSteps.map((s) => s.id));
    ids.assign(srcHunks.map((h) => h.id));
    ids.assign(srcClaims.map((c) => c.id));
    ids.assign(srcEvalCases.map((c) => c.id));
    ids.assign(srcEvalRuns.map((e) => e.id));
    ids.assign(srcLedger.map((l) => l.id));

    counts.page_versions = await insertAll(
      tx,
      pageVersions,
      srcVersions.map((v) => ({
        ...v,
        id: ids.need(v.id, "page version"),
        pageId: ids.need(v.pageId, "page"),
        refreshRunId: ids.soft(v.refreshRunId),
        cmsPublicationId: ids.soft(v.cmsPublicationId),
      })),
      100,
    );
    counts.aeo_prompts = await insertAll(
      tx,
      aeoPrompts,
      srcPrompts.map((p) => ({ ...p, id: ids.need(p.id, "AEO prompt"), workspaceId: cloneId })),
    );
    counts.aeo_probe_runs = await insertAll(
      tx,
      aeoProbeRuns,
      srcProbes.map((p) => ({
        ...ids.deep(p),
        id: ids.need(p.id, "AEO probe run"),
        workspaceId: cloneId,
        promptId: ids.need(p.promptId, "AEO prompt"),
        batchId: ids.need(p.batchId, "AEO batch"),
      })),
      200,
    );
    counts.refresh_runs = await insertAll(
      tx,
      refreshRuns,
      srcRuns.map((r) => ({
        ...ids.deep(r),
        id: ids.need(r.id, "run"),
        workspaceId: cloneId,
        pageId: ids.need(r.pageId, "run page"),
        brandProfileId: ids.nullable(r.brandProfileId, "run brand profile"),
      })),
    );
    counts.run_steps = await insertAll(
      tx,
      runSteps,
      srcSteps.map((s) => ({ ...ids.deep(s), id: ids.need(s.id, "run step"), refreshRunId: ids.need(s.refreshRunId, "run") })),
      100,
    );
    counts.refresh_hunks = await insertAll(
      tx,
      refreshHunks,
      srcHunks.map((h) => ({
        ...ids.deep(h),
        id: ids.need(h.id, "hunk"),
        refreshRunId: ids.need(h.refreshRunId, "run"),
        pageId: ids.need(h.pageId, "hunk page"),
      })),
    );
    counts.claim_verifications = await insertAll(
      tx,
      claimVerifications,
      srcClaims.map((c) => ({
        ...ids.deep(c),
        id: ids.need(c.id, "claim"),
        refreshRunId: ids.need(c.refreshRunId, "run"),
        hunkId: ids.need(c.hunkId, "hunk"),
        factId: ids.nullable(c.factId, "claim fact"),
      })),
    );
    // Sign-offs bind the site, run, edit and evidence. A copied hash must never authorize a new edit.
    const receipts = runIdList.length
      ? await tx.select().from(reviewExceptions).where(inArray(reviewExceptions.refreshRunId, runIdList)) : [];
    ids.assign(receipts.map(r => r.id));
    counts.review_exceptions = await insertAll(tx, reviewExceptions, receipts.map(r => ({
      ...ids.deep(r),
      refreshRunId: ids.need(r.refreshRunId, "sign-off run"),
      hunkId: ids.need(r.hunkId, "sign-off edit"),
      fingerprint: createHash("sha256").update(`history:${cloneId}:${r.id}`).digest("hex"),
    })));
    // Only a still-current decision on an open run may be rebound in the disposable mirror.
    // Historical and superseded records keep their inert, clone-specific digests.
    const signedRuns = new Set(receipts.filter(r => !r.supersededAt).map(r => r.refreshRunId));
    for (const run of srcRuns) {
      if (!signedRuns.has(run.id) || !["awaiting_approval", "publishing"].includes(run.state)) continue;
      const source = await loadReviewContext(tx, run.id);
      const copy = await loadReviewContext(tx, ids.need(run.id, "sign-off run"));
      for (const r of receipts) {
        if (r.refreshRunId !== run.id || r.supersededAt) continue;
        const decision = source.exceptions.get(r.hunkId);
        if (!decision?.receipt?.current) continue;
        const next = copy.exceptions.get(ids.need(r.hunkId, "sign-off edit"));
        assert(next && next.fingerprint !== r.fingerprint &&
          !jsonDiff(ids.deep(decision.concerns), next.concerns).length, "clone: sign-off concerns changed");
        await tx.update(reviewExceptions).set({ fingerprint: next.fingerprint })
          .where(eq(reviewExceptions.id, ids.need(r.id, "sign-off")));
      }
    }
    counts.eval_cases = await insertAll(
      tx,
      evalCases,
      srcEvalCases.map((c) => ({
        ...ids.deep(c),
        id: ids.need(c.id, "eval case"),
        workspaceId: cloneId,
        pageId: ids.nullable(c.pageId, "eval case page"),
        refreshRunId: ids.nullable(c.refreshRunId, "eval case run"),
        hunkId: ids.nullable(c.hunkId, "eval case hunk"),
      })),
    );
    counts.eval_runs = await insertAll(
      tx,
      evalRuns,
      srcEvalRuns.map((e) => ({
        ...ids.deep(e),
        id: ids.need(e.id, "eval run"),
        workspaceId: cloneId,
        refreshRunId: ids.nullable(e.refreshRunId, "eval run's refresh run"),
        evalCaseId: ids.nullable(e.evalCaseId, "eval run's case"),
      })),
    );
    counts.llm_cost_ledger = await insertAll(
      tx,
      llmCostLedger,
      srcLedger.map((l) => ({
        ...ids.deep(l),
        id: ids.need(l.id, "ledger row"),
        workspaceId: cloneId,
        refreshRunId: ids.nullable(l.refreshRunId, "ledger run"),
        runStepId: ids.nullable(l.runStepId, "ledger step"),
        aeoProbeRunId: ids.soft(l.aeoProbeRunId),
      })),
    );

    const sortedRuns = [...srcRuns].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id));
    result.runIdMap = new Map(sortedRuns.map((r) => [r.id, ids.need(r.id, "run")]));
    result.runIds = sortedRuns.map((r) => ids.need(r.id, "run"));
    result.awaitingRunIds = sortedRuns.filter((r) => r.state === "awaiting_approval").map((r) => ids.need(r.id, "run"));
    return result;
  });
}

/* ------------------------------------------------------------------ */
/* Delete / list                                                       */
/* ------------------------------------------------------------------ */

/** Delete a clone workspace (DB rows + content mirror). Refuses the seeded workspace and anything that is not a clone. */
export async function deleteClone(cloneId: string, seededId?: string): Promise<{ deletedRows: boolean; mirrorRemoved: boolean }> {
  const db = getDb();
  const seeded = seededId ?? (await seededWorkspaceId(db));
  assert(cloneId.toLowerCase() !== seeded.toLowerCase(), "refusing to delete the seeded workspace");
  const base = mirrorPaths(DEFAULT_MIRROR_ROOT, cloneId).base; // also validates the id is a uuid
  const [ws] = await db.select({ siteUrl: workspaces.siteUrl }).from(workspaces).where(eq(workspaces.id, cloneId));
  if (ws) {
    assert(isCloneSiteUrl(ws.siteUrl), `refusing to delete non-clone workspace ${cloneId} (${ws.siteUrl})`);
    await db.transaction(async (tx) => {
      // Runs first: claim_verifications → brand_facts and refresh_runs → brand_profiles must go before the
      // workspace cascade removes the facts/profiles they point at.
      await tx.delete(refreshRuns).where(eq(refreshRuns.workspaceId, cloneId));
      await tx.delete(workspaces).where(eq(workspaces.id, cloneId));
    });
  }
  const mirrorExisted = existsSync(base);
  if (path.resolve(base).startsWith(path.resolve(DEFAULT_MIRROR_ROOT) + path.sep)) await rm(base, { recursive: true, force: true });
  return { deletedRows: !!ws, mirrorRemoved: mirrorExisted };
}

/** Bare git repo of a workspace's local content mirror (github_pr adapter, local mode). */
export function mirrorOrigin(workspaceId: string): string {
  return mirrorPaths(DEFAULT_MIRROR_ROOT, workspaceId).origin;
}

export interface CloneListing {
  clones: { id: string; name: string; siteUrl: string; createdAt: string; runsByState: Record<string, number>; mirror: boolean }[];
  /** Content-mirror directories whose workspace no longer exists. */
  orphanMirrors: string[];
}

export async function listClones(): Promise<CloneListing> {
  const db = getDb();
  const rows = await db
    .select({ id: workspaces.id, name: workspaces.name, siteUrl: workspaces.siteUrl, createdAt: workspaces.createdAt })
    .from(workspaces)
    .where(or(...Object.values(CLONE_MARKERS).map((m) => like(workspaces.siteUrl, `%?${m}=%`))))
    .orderBy(workspaces.createdAt);
  const clones = await Promise.all(
    rows
      .filter((r) => isCloneSiteUrl(r.siteUrl))
      .map(async (r) => {
        const states = await db
          .select({ state: refreshRuns.state, n: sql<number>`count(*)::int` })
          .from(refreshRuns)
          .where(eq(refreshRuns.workspaceId, r.id))
          .groupBy(refreshRuns.state);
        return {
          id: r.id,
          name: r.name,
          siteUrl: r.siteUrl,
          createdAt: r.createdAt.toISOString(),
          runsByState: Object.fromEntries(states.map((s) => [s.state, s.n])),
          mirror: existsSync(mirrorPaths(DEFAULT_MIRROR_ROOT, r.id).base),
        };
      }),
  );
  const all = new Set((await db.select({ id: workspaces.id }).from(workspaces)).map((w) => w.id.toLowerCase()));
  const dirs = existsSync(DEFAULT_MIRROR_ROOT) ? await readdir(DEFAULT_MIRROR_ROOT) : [];
  return { clones, orphanMirrors: dirs.filter((d) => !all.has(d.toLowerCase())).map((d) => path.join(DEFAULT_MIRROR_ROOT, d)) };
}

/* ------------------------------------------------------------------ */
/* Snapshot (read-only SQL): every row of every table the workspace owns */
/* ------------------------------------------------------------------ */

const rowsHash = (alias: string) => `count(*)::text || ':' || md5(coalesce(string_agg(${alias}::text, E'\\n' order by ${alias}.id), ''))`;
const viaRun = (table: string) => `select ${rowsHash("t")} as v from ${table} t join refresh_runs r on r.id = t.refresh_run_id where r.workspace_id = $1`;
const viaWs = (table: string) => `select ${rowsHash("t")} as v from ${table} t where t.workspace_id = $1`;

const SNAPSHOT_SQL: Record<string, string> = {
  workspaces: `select ${rowsHash("t")} as v from workspaces t where t.id = $1`,
  pages: viaWs("pages"),
  offer_reviews: `select ${rowsHash("t")} as v from offer_reviews t join pages p on p.id = t.page_id where p.workspace_id = $1`,
  page_versions: `select ${rowsHash("t")} as v from page_versions t join pages p on p.id = t.page_id where p.workspace_id = $1`,
  brand_profiles: viaWs("brand_profiles"),
  brand_facts: viaWs("brand_facts"),
  proposed_rules: viaWs("proposed_rules"),
  gsc_metrics: viaWs("gsc_metrics"),
  aeo_prompts: viaWs("aeo_prompts"),
  aeo_probe_runs: viaWs("aeo_probe_runs"),
  refresh_runs: viaWs("refresh_runs"),
  "refresh_runs.states": `select coalesce(string_agg(concat_ws('=', state, n), ',' order by state), '') as v from (select state::text, count(*) n from refresh_runs where workspace_id = $1 group by 1) s`,
  run_steps: viaRun("run_steps"),
  refresh_hunks: viaRun("refresh_hunks"),
  // Private reviewer notes are hashed for seed-integrity checks but never copied as approvals to a new website.
  review_exceptions: viaRun("review_exceptions"),
  "refresh_hunks.review": `select coalesce(string_agg(concat_ws('=', review_status, n), ',' order by review_status), '') as v from (select h.review_status::text, count(*) n from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1 group by 1) s`,
  claim_verifications: viaRun("claim_verifications"),
  eval_cases: viaWs("eval_cases"),
  eval_runs: viaWs("eval_runs"),
  cms_publications: viaRun("cms_publications"),
  webhook_deliveries: viaWs("webhook_deliveries"),
  eval_suite_runs: viaWs("eval_suite_runs"),
  llm_cost_ledger: viaWs("llm_cost_ledger"),
};

/** `<rows>:<md5 of every row's text form>` per table (plus readable state summaries and the content-mirror presence). */
export async function snapshot(workspaceId: string): Promise<Record<string, string>> {
  const pool = getPool();
  const entries = await Promise.all(
    Object.entries(SNAPSHOT_SQL).map(async ([name, text]): Promise<[string, string]> => {
      const { rows } = await pool.query<{ v: string | null }>(text, [workspaceId]);
      return [name, String(rows[0]?.v ?? "null")];
    }),
  );
  entries.push(["content_mirror", existsSync(mirrorPaths(DEFAULT_MIRROR_ROOT, workspaceId).base) ? "present" : "absent"]);
  return Object.fromEntries(entries);
}

/** Human-readable differences between two snapshots (empty = identical). */
export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys.filter((k) => before[k] !== after[k]).map((k) => `${k}: ${before[k] ?? "(missing)"} → ${after[k] ?? "(missing)"}`);
}

/* ------------------------------------------------------------------ */
/* Seeded-vs-clone run detail diff (HTTP, read-only)                   */
/* ------------------------------------------------------------------ */

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * The gate's `N ungrounded claim(s): "a"; "b"` reason lists claims in the order feedback/context.ts#loadReviewContext
 * reads them — a query without ORDER BY, i.e. physical row order, which differs between any two copies of the same
 * rows. Compared as a set.
 */
const UNGROUNDED_REASON = /^(\d+ ungrounded claim\(s\): )(".*")$/s;

/**
 * Ids → "<id>", ISO timestamps → "<ts>", the clone's site URL → the source's, the ungrounded-claim reason list sorted.
 * Everything else is compared verbatim.
 */
export function normalizeForDiff(value: unknown, siteUrlMap: [string, string][] = []): unknown {
  if (typeof value === "string") {
    if (ISO_TS.test(value)) return "<ts>";
    let s = value;
    for (const [from, to] of siteUrlMap) s = s.split(from).join(to);
    const m = UNGROUNDED_REASON.exec(s);
    if (m) s = `${m[1]}${m[2]!.split(/(?<="); (?=")/).sort().join("; ")}`;
    return s.replace(UUID_G, "<id>");
  }
  if (Array.isArray(value)) return value.map((v) => normalizeForDiff(v, siteUrlMap));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeForDiff(v, siteUrlMap)]));
  }
  return value;
}

/** Paths where two JSON values differ (at most `limit`). */
export function jsonDiff(a: unknown, b: unknown, limit = 25, at = "$"): string[] {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, p: string) => {
    if (out.length >= limit) return;
    if (Object.is(x, y)) return;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) out.push(`${p}: length ${x.length} ≠ ${y.length}`);
      for (let i = 0; i < Math.min(x.length, y.length); i++) walk(x[i], y[i], `${p}[${i}]`);
      return;
    }
    if (x && y && typeof x === "object" && typeof y === "object" && !Array.isArray(x) && !Array.isArray(y)) {
      const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].sort();
      for (const k of keys) walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${p}.${k}`);
      return;
    }
    out.push(`${p}: ${JSON.stringify(x)?.slice(0, 120)} ≠ ${JSON.stringify(y)?.slice(0, 120)}`);
  };
  walk(a, b, at);
  return out;
}

interface RunListItem {
  id: string;
  state: string;
  createdAt: string;
  page: { path: string };
}

interface RunDetailLike {
  run: { state: string };
  hunks: { claims: unknown[]; exception?: { fingerprint: string } | null }[];
  approval: { eligible: number; blocked: number; bulkApprovableHunkIds: string[] };
}

/** Compare the entire decision, but require each scoped hash to be unique, including across the two sites. */
export function compareRunDetails(source: RunDetailLike, copy: RunDetailLike, siteUrlMap: [string, string][] = []): string[] {
  const hashes = new Set<string>();
  const errors: string[] = [];
  function comparable(detail: RunDetailLike) {
    return { ...detail, hunks: detail.hunks.map((h, index) => {
      if (!h.exception) return h;
      const { fingerprint, ...decision } = h.exception;
      if (!/^[a-f0-9]{64}$/.test(fingerprint) || hashes.has(fingerprint)) {
        errors.push(`$.hunks[${index}].exception.fingerprint: invalid or reused sign-off hash`);
      }
      hashes.add(fingerprint);
      return { ...h, exception: decision };
    }) };
  }
  const a = normalizeForDiff(comparable(source));
  const b = normalizeForDiff(comparable(copy), siteUrlMap);
  return [...errors, ...jsonDiff(a, b)];
}

export interface RunPairDiff {
  seededRunId: string;
  cloneRunId: string;
  path: string;
  state: string;
  hunks: number;
  claims: number;
  eligible: number;
  blocked: number;
  bulkApprovable: number;
  identical: boolean;
  differences: string[];
}

export interface CloneVerification {
  ok: boolean;
  pairs: RunPairDiff[];
  unpaired: string[];
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET ${url} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/**
 * Pair every seeded run with its clone (same page path + created_at, which the clone preserves) and diff their full
 * `GET /runs/:id` bodies after normalizeForDiff. `apiBase` ends in `/api`. Read-only.
 */
export async function verifyCloneRuns(apiBase: string, seededId: string, cloneId: string): Promise<CloneVerification> {
  const base = apiBase.replace(/\/+$/, "");
  const [seededWs, cloneWs, seededRuns, cloneRuns] = await Promise.all([
    getJson<{ siteUrl: string }>(`${base}/workspaces/${seededId}`),
    getJson<{ siteUrl: string }>(`${base}/workspaces/${cloneId}`),
    getJson<{ items: RunListItem[] }>(`${base}/workspaces/${seededId}/runs?limit=100`),
    getJson<{ items: RunListItem[] }>(`${base}/workspaces/${cloneId}/runs?limit=100`),
  ]);
  const key = (r: RunListItem) => `${r.page.path}@${r.createdAt}`;
  const cloneByKey = new Map(cloneRuns.items.map((r) => [key(r), r]));
  const siteUrlMap: [string, string][] = [[cloneWs.siteUrl, seededWs.siteUrl]];
  const pairs: RunPairDiff[] = [];
  const unpaired: string[] = [];
  for (const s of seededRuns.items) {
    const c = cloneByKey.get(key(s));
    cloneByKey.delete(key(s));
    if (!c) {
      unpaired.push(`seeded run ${s.id} (${key(s)}) has no clone`);
      continue;
    }
    const [sd, cd] = await Promise.all([getJson<RunDetailLike>(`${base}/runs/${s.id}`), getJson<RunDetailLike>(`${base}/runs/${c.id}`)]);
    const differences = compareRunDetails(sd, cd, siteUrlMap);
    pairs.push({
      seededRunId: s.id,
      cloneRunId: c.id,
      path: s.page.path,
      state: sd.run.state,
      hunks: sd.hunks.length,
      claims: sd.hunks.reduce((n, h) => n + h.claims.length, 0),
      eligible: sd.approval.eligible,
      blocked: sd.approval.blocked,
      bulkApprovable: sd.approval.bulkApprovableHunkIds.length,
      identical: differences.length === 0,
      differences,
    });
  }
  for (const c of cloneByKey.values()) unpaired.push(`clone run ${c.id} (${key(c)}) has no seeded source`);
  return { ok: unpaired.length === 0 && pairs.length > 0 && pairs.every((p) => p.identical), pairs, unpaired };
}
