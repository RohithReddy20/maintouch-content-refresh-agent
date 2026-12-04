/**
 * M2 LIVE smoke over HTTP (real network, real LLM via the configured provider, real maintouch.com data):
 *   pnpm --filter @maintouch/api run m2:smoke
 *
 *  1. Uses the API at API_BASE_URL (default http://127.0.0.1:3001); if it is not healthy, spawns `tsx src/main.ts`
 *     itself (PORT from the URL) and stops it at the end.
 *  2. Snapshots the seeded maintouch.com workspace (counts + hashes) BEFORE and AFTER; any change = FAIL.
 *  3. READ-ONLY checks of every core GET route on the seeded workspace (+ SSE connect). Non-GET requests that
 *     name a seeded id are refused by this script before they are sent.
 *  4. MUTATING end-to-end flow in a disposable CLONE workspace (SQL copy of the seeded pages, active brand profile +
 *     its verbatim facts, GSC rows): crawl one real blog page → refresh → awaiting_approval → approve eligible hunks,
 *     reject one (→ rule + regression case) → accept the rule (→ brand profile v2) → publish via the github_pr local
 *     mirror → published → duplicate publish request (still exactly 1 publication) → rollback (revert commit) →
 *     regressions eval catches the rule. SSE events are captured throughout. The clone (and its mirror) is deleted.
 *  5. Writes evals/m2-smoke-report.json (timings, ids, SHAs, counts, costs, SSE counts, PASS/FAIL per check) and
 *     exits non-zero on any failure.
 *
 * `--plan` prints the seeded snapshot + the page it would refresh, read-only (no server, no HTTP, no writes).
 * Env: API_BASE_URL, SMOKE_PAGE_URL (force the page), SMOKE_REFRESH_TIMEOUT_MS (default 360000),
 *      SMOKE_ALLOW_OVERRIDE=1 (if no hunk is clean-approvable, override-approve one that passes invariants).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import { AUTO_LOCKED_PATHS, REJECTION_REASONS, type RejectionReason } from "@maintouch/shared";
import { DEFAULT_MIRROR_ROOT, mirrorPaths } from "../cms/github.js";
import { closeDb, getDb, getPool } from "../db/client.js";
import { brandFacts, brandProfiles, cmsPublications, gscMetrics, pages, refreshRuns, workspaces } from "../db/schema.js";
import { DATA_DIR } from "../lib/crypto.js";
import { factsProfileIdOf } from "../refresh/context.js";

const execFileP = promisify(execFile);

const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_ROOT = path.resolve(API_DIR, "../..");
const REPORT_PATH = path.join(REPO_ROOT, "evals", "m2-smoke-report.json");
const SERVER_LOG = path.join(DATA_DIR, "m2-smoke-server.log");
const SEEDED_SITE_URL = "https://maintouch.com";
const API_BASE = (process.env.API_BASE_URL ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
const REFRESH_TIMEOUT_MS = Number(process.env.SMOKE_REFRESH_TIMEOUT_MS ?? 6 * 60_000);
const CRAWL_TIMEOUT_MS = 3 * 60_000;
const PUBLISH_TIMEOUT_MS = 3 * 60_000;
const SERVER_START_TIMEOUT_MS = 90_000;
const HTTP_TIMEOUT_MS = 60_000;
const OFFER_COPY_RE = /\b(free|trial|pricing|discount|coupon|promo)\b|\$\s?\d/i;

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

type Status = "PASS" | "FAIL" | "SKIP" | "WARN";
interface CheckResult {
  section: string;
  name: string;
  status: Status;
  ms: number;
  detail: string;
}

const report = {
  startedAt: new Date().toISOString(),
  finishedAt: "",
  durationMs: 0,
  result: "FAIL" as "PASS" | "FAIL",
  apiBaseUrl: API_BASE,
  serverSpawned: false,
  serverLog: null as string | null,
  checks: [] as CheckResult[],
  seeded: { workspaceId: "", unchanged: false, before: {} as Record<string, string>, after: {} as Record<string, string>, diff: [] as string[] },
  readOnly: {} as Record<string, unknown>,
  flow: {} as Record<string, unknown>,
  timings: {} as Record<string, number>,
  sse: { seededConnected: false, cloneEventCounts: {} as Record<string, number>, runStateTransitions: [] as string[] },
};

const log = (msg: string) => console.log(`[smoke ${new Date().toISOString().slice(11, 19)}] ${msg}`);

function record(section: string, name: string, status: Status, ms: number, detail: string): void {
  report.checks.push({ section, name, status, ms, detail });
  const tag = status === "PASS" ? "PASS" : status === "FAIL" ? "FAIL" : status;
  console.log(`  ${tag.padEnd(4)} [${section}] ${name}${detail ? ` — ${detail}` : ""} (${ms} ms)`);
}

/** Run one check; returns the value or undefined on failure (recorded, never thrown). */
async function check<T>(section: string, name: string, fn: () => Promise<T>, describe?: (v: T) => string): Promise<T | undefined> {
  const t0 = Date.now();
  try {
    const v = await fn();
    record(section, name, "PASS", Date.now() - t0, describe ? describe(v) : "");
    return v;
  } catch (err) {
    record(section, name, "FAIL", Date.now() - t0, err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

/** Like check() but throws on failure (the rest of a dependent flow cannot continue). */
async function must<T>(section: string, name: string, fn: () => Promise<T>, describe?: (v: T) => string): Promise<T> {
  const v = await check(section, name, fn, describe);
  if (v === undefined) throw new FlowAbort(`${section}: ${name} failed`);
  return v;
}

class FlowAbort extends Error {}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

/** Ids of the seeded workspace (and its runs/hunks/rules): mutating requests naming them are refused. */
const protectedIds = new Set<string>();

interface HttpResult<T> {
  status: number;
  body: T;
  ms: number;
}

async function http<T = Record<string, unknown>>(
  method: "GET" | "POST" | "PATCH",
  p: string,
  opts: { body?: unknown; expect?: number[]; timeoutMs?: number } = {},
): Promise<HttpResult<T>> {
  if (method !== "GET") {
    for (const id of protectedIds) {
      if (p.includes(id)) throw new Error(`REFUSED: ${method} ${p} targets the seeded demo workspace (read-only)`);
    }
  }
  const t0 = Date.now();
  const res = await fetch(`${API_BASE}/api${p}`, {
    method,
    headers: { "content-type": "application/json", accept: "application/json" },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  const ms = Date.now() - t0;
  const expect = opts.expect ?? [200];
  if (!expect.includes(res.status)) {
    throw new Error(`${method} ${p} → HTTP ${res.status} (expected ${expect.join("/")}): ${JSON.stringify(body).slice(0, 400)}`);
  }
  return { status: res.status, body: body as T, ms };
}

const get = <T = Record<string, unknown>>(p: string, expect?: number[]) => http<T>("GET", p, expect ? { expect } : {});

/* ------------------------------------------------------------------ */
/* SSE client                                                          */
/* ------------------------------------------------------------------ */

interface SseClient {
  events: Record<string, unknown>[];
  connected: Promise<void>;
  close: () => void;
}

function openSse(workspaceId: string): SseClient {
  const ctrl = new AbortController();
  const events: Record<string, unknown>[] = [];
  let resolveConnected!: () => void;
  let rejectConnected!: (e: unknown) => void;
  const connected = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });
  void (async () => {
    const res = await fetch(`${API_BASE}/api/workspaces/${workspaceId}/events`, { signal: ctrl.signal, headers: { accept: "text/event-stream" } });
    if (res.status !== 200 || !res.body) throw new Error(`SSE HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes(": connected")) resolveConnected();
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data: "))
          .map((l) => l.slice(6))
          .join("\n");
        if (data) {
          try {
            events.push(JSON.parse(data) as Record<string, unknown>);
          } catch {
            /* ignore malformed frame */
          }
        }
      }
    }
  })().catch((err: unknown) => {
    if (!ctrl.signal.aborted) rejectConnected(err);
  });
  return { events, connected, close: () => ctrl.abort() };
}

/* ------------------------------------------------------------------ */
/* Server lifecycle                                                    */
/* ------------------------------------------------------------------ */

async function healthy(): Promise<{ ok: boolean; body?: Record<string, unknown> }> {
  try {
    const res = await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
    const body = (await res.json()) as Record<string, unknown>;
    return { ok: res.status === 200, body };
  } catch {
    return { ok: false };
  }
}

async function ensureServer(): Promise<ChildProcess | null> {
  const h = await healthy();
  if (h.ok) {
    log(`using the running API at ${API_BASE}`);
    return null;
  }
  const port = new URL(API_BASE).port || "3001";
  await mkdir(path.dirname(SERVER_LOG), { recursive: true });
  const out = createWriteStream(SERVER_LOG, { flags: "w" });
  log(`no healthy API at ${API_BASE}: spawning tsx src/main.ts (PORT=${port}, log ${SERVER_LOG})`);
  const child = spawn(path.join(API_DIR, "node_modules", ".bin", "tsx"), ["src/main.ts"], {
    cwd: API_DIR,
    env: { ...process.env, PORT: port },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  report.serverSpawned = true;
  report.serverLog = SERVER_LOG;
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`spawned API exited early with code ${child.exitCode} (see ${SERVER_LOG})`);
    if ((await healthy()).ok) {
      log("spawned API is healthy");
      return child;
    }
    await sleep(1000);
  }
  child.kill("SIGTERM");
  throw new Error(`spawned API not healthy within ${SERVER_START_TIMEOUT_MS / 1000}s (see ${SERVER_LOG})`);
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  log("stopping the spawned API (SIGTERM)");
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  await exited;
  clearTimeout(timer);
  log(`spawned API exited (code ${child.exitCode ?? "signal"})`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Seeded snapshot (read-only SQL)                                     */
/* ------------------------------------------------------------------ */

async function snapshot(ws: string): Promise<Record<string, string>> {
  const pool = getPool();
  const q = async (name: string, text: string): Promise<[string, string]> => {
    const { rows } = await pool.query<{ v: string | null }>(text, [ws]);
    return [name, String(rows[0]?.v ?? "null")];
  };
  const entries = await Promise.all([
    q("workspace", `select md5(row(cooldown_days, diff_budget, gsc_mode, gsc_refresh_token_enc, gsc_property_url, gsc_last_sync_at, gsc_last_error, last_crawl_at, cms_adapter, webhook_url, webhook_secret_enc, schedule_enabled, schedule_cron, schedule_max_runs, updated_at)::text) as v from workspaces where id = $1`),
    q("pages", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', id, content_hash, last_published_at, last_crawled_at, updated_at), ',' order by id), '')) as v from pages where workspace_id = $1`),
    q("page_versions", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', v.id, v.version, v.content_hash), ',' order by v.id), '')) as v from page_versions v join pages p on p.id = v.page_id where p.workspace_id = $1`),
    q("refresh_runs", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', id, state, review_note, publish_adapter, updated_at), ',' order by id), '')) as v from refresh_runs where workspace_id = $1`),
    q("refresh_runs.states", `select coalesce(string_agg(concat_ws('=', state, n), ',' order by state), '') as v from (select state::text, count(*) n from refresh_runs where workspace_id = $1 group by 1) s`),
    q("refresh_hunks", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', h.id, h.review_status, h.edited_text, h.rejection_reason), ',' order by h.id), '')) as v from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1`),
    q("refresh_hunks.review", `select coalesce(string_agg(concat_ws('=', review_status, n), ',' order by review_status), '') as v from (select h.review_status::text, count(*) n from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1 group by 1) s`),
    q("run_steps", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', s.id, s.status, s.attempt), ',' order by s.id), '')) as v from run_steps s join refresh_runs r on r.id = s.refresh_run_id where r.workspace_id = $1`),
    q("claim_verifications", `select count(*)::text as v from claim_verifications c join refresh_runs r on r.id = c.refresh_run_id where r.workspace_id = $1`),
    q("eval_runs", `select count(*)::text as v from eval_runs e join refresh_runs r on r.id = e.refresh_run_id where r.workspace_id = $1`),
    q("proposed_rules", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', id, status), ',' order by id), '')) as v from proposed_rules where workspace_id = $1`),
    q("eval_cases", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', id, kind), ',' order by id), '')) as v from eval_cases where workspace_id = $1`),
    q("eval_suite_runs", `select count(*)::text as v from eval_suite_runs where workspace_id = $1`),
    q("cms_publications", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', c.id, c.status), ',' order by c.id), '')) as v from cms_publications c join refresh_runs r on r.id = c.refresh_run_id where r.workspace_id = $1`),
    q("brand_profiles", `select count(*)::text || ':' || md5(coalesce(string_agg(concat_ws('|', id, version, active), ',' order by version), '')) as v from brand_profiles where workspace_id = $1`),
    q("brand_facts", `select count(*)::text as v from brand_facts where workspace_id = $1`),
    q("gsc_metrics", `select count(*)::text as v from gsc_metrics where workspace_id = $1`),
    q("aeo_probe_runs", `select count(*)::text as v from aeo_probe_runs where workspace_id = $1`),
    q("webhook_deliveries", `select count(*)::text as v from webhook_deliveries where workspace_id = $1`),
    q("llm_cost_ledger", `select count(*)::text as v from llm_cost_ledger where workspace_id = $1`),
  ]);
  return Object.fromEntries(entries);
}

/* ------------------------------------------------------------------ */
/* Clone workspace (SQL; reads the seeded rows, writes only new rows)  */
/* ------------------------------------------------------------------ */

async function createClone(seededId: string): Promise<{ id: string; siteUrl: string; pageIdByUrl: Map<string, string>; profileId: string; facts: number; gscRows: number }> {
  const db = getDb();
  const ts = Date.now();
  const siteUrl = `${SEEDED_SITE_URL}/?m2-smoke=${ts}`;
  return db.transaction(async (tx) => {
    const [src] = await tx.select().from(workspaces).where(eq(workspaces.id, seededId));
    assert(src, "seeded workspace vanished");
    const [ws] = await tx
      .insert(workspaces)
      .values({
        name: `maintouch.com (m2-smoke clone ${new Date(ts).toISOString()})`,
        siteUrl,
        sitemapUrl: src.sitemapUrl,
        cooldownDays: src.cooldownDays,
        diffBudget: src.diffBudget,
        gscMode: "fixture_replay",
        cmsAdapter: "github_pr",
        scheduleEnabled: false,
      })
      .returning({ id: workspaces.id });
    assert(ws, "clone insert returned no row");

    const srcPages = await tx.select().from(pages).where(eq(pages.workspaceId, seededId));
    const pageIdByOld = new Map<string, string>();
    const pageIdByUrl = new Map<string, string>();
    for (let i = 0; i < srcPages.length; i += 50) {
      const chunk = srcPages.slice(i, i + 50);
      const inserted = await tx
        .insert(pages)
        .values(chunk.map(({ id: _id, createdAt: _c, updatedAt: _u, workspaceId: _w, ...rest }) => ({ ...rest, workspaceId: ws.id })))
        .returning({ id: pages.id, url: pages.url });
      for (const r of inserted) pageIdByUrl.set(r.url, r.id);
    }
    for (const p of srcPages) {
      const id = pageIdByUrl.get(p.url);
      if (id) pageIdByOld.set(p.id, id);
    }

    const [profile] = await tx
      .select()
      .from(brandProfiles)
      .where(and(eq(brandProfiles.workspaceId, seededId), eq(brandProfiles.active, true)));
    assert(profile, "seeded workspace has no active brand profile");
    const [newProfile] = await tx
      .insert(brandProfiles)
      .values({
        workspaceId: ws.id,
        version: 1,
        active: true,
        profile: profile.profile,
        sourcePageUrls: profile.sourcePageUrls,
        extractionModel: profile.extractionModel,
        changeNote: `m2-smoke clone of ${SEEDED_SITE_URL} profile v${profile.version}`,
      })
      .returning({ id: brandProfiles.id });
    assert(newProfile, "profile insert returned no row");
    const srcFacts = await tx.select().from(brandFacts).where(eq(brandFacts.brandProfileId, factsProfileIdOf(profile)));
    const factRows = srcFacts.flatMap(({ id: _id, createdAt: _c, workspaceId: _w, brandProfileId: _b, sourcePageId, ...rest }) => {
      const mapped = pageIdByOld.get(sourcePageId);
      return mapped ? [{ ...rest, workspaceId: ws.id, brandProfileId: newProfile.id, sourcePageId: mapped }] : [];
    });
    assert(factRows.length === srcFacts.length, `${srcFacts.length - factRows.length} fact(s) cite a page missing from the clone`);
    for (let i = 0; i < factRows.length; i += 200) await tx.insert(brandFacts).values(factRows.slice(i, i + 200));

    const srcGsc = await tx.select().from(gscMetrics).where(eq(gscMetrics.workspaceId, seededId));
    let gscRows = 0;
    for (let i = 0; i < srcGsc.length; i += 1000) {
      const rows = srcGsc
        .slice(i, i + 1000)
        .flatMap(({ id: _id, workspaceId: _w, pageId, ...rest }) => {
          const mapped = pageId ? pageIdByOld.get(pageId) : undefined;
          return mapped ? [{ ...rest, workspaceId: ws.id, pageId: mapped }] : [];
        });
      if (rows.length) await tx.insert(gscMetrics).values(rows);
      gscRows += rows.length;
    }
    return { id: ws.id, siteUrl, pageIdByUrl, profileId: newProfile.id, facts: srcFacts.length, gscRows };
  });
}

async function deleteClone(cloneId: string, seededId: string): Promise<void> {
  assert(cloneId !== seededId, "refusing to delete the seeded workspace");
  const db = getDb();
  const [ws] = await db.select({ siteUrl: workspaces.siteUrl }).from(workspaces).where(eq(workspaces.id, cloneId));
  if (ws) {
    assert(ws.siteUrl.includes("m2-smoke="), `refusing to delete non-clone workspace ${ws.siteUrl}`);
    await db.delete(refreshRuns).where(eq(refreshRuns.workspaceId, cloneId)); // claims → facts FK has no cascade
    await db.delete(workspaces).where(eq(workspaces.id, cloneId));
  }
  const base = mirrorPaths(DEFAULT_MIRROR_ROOT, cloneId).base;
  if (path.resolve(base).startsWith(path.resolve(DEFAULT_MIRROR_ROOT) + path.sep)) await rm(base, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* Helpers for the flow                                                */
/* ------------------------------------------------------------------ */

/**
 * A real blog post for the live refresh: not locked, never refreshed in the seeded workspace (so not one of the M1
 * pages), 800–2500 words, and no offer / free-tier / pricing copy (that copy stays locked). Smallest first (cheaper
 * LLM calls). SMOKE_PAGE_URL forces a page.
 */
async function pickPage(seededId: string, touchedPageIds: Set<string>) {
  const db = getDb();
  const seededPages = await db.select().from(pages).where(eq(pages.workspaceId, seededId));
  const [profile] = await db.select().from(brandProfiles).where(and(eq(brandProfiles.workspaceId, seededId), eq(brandProfiles.active, true)));
  const locked = new Set<string>([...AUTO_LOCKED_PATHS, ...(profile?.profile.lockedPages ?? [])]);
  const forced = process.env.SMOKE_PAGE_URL;
  const candidates = seededPages
    .filter((p) => (forced ? p.url === forced : p.pageType === "blog" && !p.locked && !locked.has(p.path) && !touchedPageIds.has(p.id)))
    .filter((p) => forced || (p.wordCount >= 800 && p.wordCount <= 2500 && !OFFER_COPY_RE.test(p.markdown)))
    .sort((a, b) => a.wordCount - b.wordCount || a.url.localeCompare(b.url));
  const pick = candidates[0];
  assert(pick, forced ? `SMOKE_PAGE_URL ${forced} not found` : "no blog page matches the smoke criteria (set SMOKE_PAGE_URL)");
  return { url: pick.url, path: pick.path, wordCount: pick.wordCount, candidates: candidates.length, alternatives: candidates.slice(1, 4).map((c) => c.url) };
}

interface HunkView {
  id: string;
  ordinal: number;
  changeType: string;
  reviewStatus: string;
  originalText: string;
  proposedText: string;
  invariantsPassed: boolean;
  judgeVerdict: { verdict: string; reasonCode: string | null } | null;
  claims: { status: string }[];
  approvalEligibility: { eligible: boolean; reasons: string[] };
}

interface RunView {
  run: { id: string; state: string; error: string | null };
  hunks: HunkView[];
  approval: { bulkApprovableHunkIds: string[]; eligible: number; blocked: number };
  eval: { overallScore: number; passed: boolean } | null;
  claimSummary: Record<string, number>;
  cost: { totalUsd: number };
}

async function waitForRun(runId: string, states: string[], timeoutMs: number): Promise<RunView> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const { body } = await get<RunView>(`/runs/${runId}`);
    if (body.run.state !== last) {
      log(`run ${runId.slice(0, 8)} → ${body.run.state}`);
      last = body.run.state;
    }
    if (states.includes(body.run.state)) return body;
    if (body.run.state === "failed" || body.run.state === "rejected") {
      throw new Error(`run ${runId} ended ${body.run.state}: ${body.run.error ?? "(no error)"}`);
    }
    await sleep(3000);
  }
  throw new Error(`run ${runId} did not reach ${states.join("|")} within ${timeoutMs / 1000}s (last: ${last})`);
}

/** A phrase the hunk ADDS (in proposed, not in original): quoting it in the reject note seeds a banned-claim rule. */
function addedPhrase(h: HunkView): string | null {
  const original = h.originalText.toLowerCase();
  const sentences = h.proposedText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s && !/[*_`#>[\]()|]/.test(s)); // plain prose only: the phrase must appear verbatim
  for (const s of sentences) {
    const words = s.replace(/[.!?:;,]+$/, "").split(/\s+/).slice(0, 10);
    const phrase = words.join(" ");
    if (words.length >= 4 && phrase.length >= 20 && h.proposedText.includes(phrase) && !original.includes(phrase.toLowerCase())) return phrase;
  }
  return null;
}

function rejectionReasonFor(h: HunkView): RejectionReason {
  const judgeCode = h.judgeVerdict?.reasonCode;
  if (h.claims.some((c) => c.status === "ungrounded")) return "unverified_claim";
  if (h.approvalEligibility.reasons.some((r) => /locked_content/.test(r))) return "locked_cta_touched";
  if (judgeCode && (REJECTION_REASONS as readonly string[]).includes(judgeCode)) return judgeCode as RejectionReason;
  return "unverified_claim";
}

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const t0 = Date.now();
  const db = getDb();
  const [seeded] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.siteUrl, SEEDED_SITE_URL));
  assert(seeded, `seeded workspace ${SEEDED_SITE_URL} not found (run M1 first)`);
  const seededId = seeded.id;
  report.seeded.workspaceId = seededId;
  protectedIds.add(seededId);
  const seededRuns = await db.select({ id: refreshRuns.id, pageId: refreshRuns.pageId }).from(refreshRuns).where(eq(refreshRuns.workspaceId, seededId));
  for (const r of seededRuns) protectedIds.add(r.id);
  const { rows: seededChildIds } = await getPool().query<{ id: string }>(
    `select h.id from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1
     union all select id from proposed_rules where workspace_id = $1`,
    [seededId],
  );
  for (const r of seededChildIds) protectedIds.add(r.id);

  log("snapshotting the seeded workspace (before)");
  report.seeded.before = await snapshot(seededId);

  if (process.argv.includes("--plan")) {
    // Read-only preview: no server, no HTTP, no writes, no report file.
    const pick = await pickPage(seededId, new Set(seededRuns.map((r) => r.pageId)));
    console.log(JSON.stringify({ seededWorkspaceId: seededId, protectedIds: protectedIds.size, snapshot: report.seeded.before, page: pick }, null, 2));
    return;
  }

  let server: ChildProcess | null = null;
  let cloneId: string | null = null;
  let cloneSse: SseClient | null = null;
  try {
    server = await ensureServer();

    /* ---------------- 1. read-only checks on the seeded workspace ---------------- */
    log("READ-ONLY checks on the seeded workspace");
    const S = "seeded";
    const ws = seededId;
    await check(S, "GET /health", async () => {
      const { body } = await get<{ status: string; db: { ok: boolean }; worker: { started?: boolean; workersRunning?: boolean } }>("/health");
      assert(body.db.ok, "db not ok");
      assert(body.worker.started, "workflow engine not started in the API process");
      if (!body.worker.workersRunning) record(S, "worker", "WARN", 0, "API runs without workers (WORKER_ENABLED=false): the flow needs a separate worker process");
      return body;
    }, (b) => `status ${b.status}`);
    await check(S, "GET /workspaces", async () => {
      const { body } = await get<{ items: { id: string; pageCount: number; awaitingApproval: number }[] }>("/workspaces");
      const w = body.items.find((i) => i.id === ws);
      assert(w && w.pageCount === 207 && w.awaitingApproval === 5, `expected 207 pages / 5 awaiting, got ${JSON.stringify(w)}`);
      return w;
    }, (w) => `207 pages, ${w.awaitingApproval} awaiting`);
    await check(S, "GET /workspaces/:ws", async () => {
      const { body } = await get<{ pages: { total: number }; brandProfile: { version: number }; gscModeLabel: string }>(`/workspaces/${ws}`);
      assert(body.pages.total === 207 && body.brandProfile.version === 1, "unexpected workspace detail");
      return body;
    }, (b) => `profile v${b.brandProfile.version}, ${b.gscModeLabel}`);
    await check(S, "GET health: offer-copy contradiction + cannibalization clusters", async () => {
      const { body, ms } = await get<{ status: string; alerts: { kind: string; title: string; evidence: Record<string, unknown> }[]; siteFindings: { cannibalizationClusters: unknown[] } }>(`/workspaces/${ws}/health`);
      const offer = body.alerts.find((a) => a.kind === "offer_copy_contradiction");
      assert(offer, "no offer_copy_contradiction alert");
      const clusters = body.siteFindings.cannibalizationClusters.length;
      assert(clusters > 0, "no cannibalization clusters");
      report.readOnly.health = { status: body.status, offerCopy: offer.title, clusters, alertKinds: body.alerts.map((a) => a.kind), ms };
      return { offer: offer.title, clusters, ms };
    }, (v) => `${v.offer}; ${v.clusters} clusters; ${v.ms} ms`);
    await check(S, "GET alerts", async () => (await get<{ counts: Record<string, number> }>(`/workspaces/${ws}/alerts`)).body.counts, (c) => JSON.stringify(c));
    await check(S, "GET pages (limit 200 + blog filter + search)", async () => {
      const all = await get<{ total: number; items: unknown[] }>(`/workspaces/${ws}/pages?limit=200`);
      const blog = await get<{ total: number }>(`/workspaces/${ws}/pages?type=blog&limit=5`);
      const search = await get<{ total: number }>(`/workspaces/${ws}/pages?q=aeo&limit=5`);
      assert(all.body.total === 207 && all.body.items.length === 200, "page list mismatch");
      return { blog: blog.body.total, search: search.body.total, ms: all.ms };
    }, (v) => `${v.blog} blog, ${v.search} match "aeo", list ${v.ms} ms`);

    const awaiting = await check(S, "GET runs?state=awaiting_approval (5)", async () => {
      const { body } = await get<{ items: { id: string; page: { id: string; url: string }; hunks: { total: number; approvalEligible: number | null } }[] }>(
        `/workspaces/${ws}/runs?state=awaiting_approval`,
      );
      assert(body.items.length === 5, `expected 5 runs, got ${body.items.length}`);
      return body.items;
    }, (items) => items.map((i) => `${i.page.url.replace(SEEDED_SITE_URL, "")} ${i.hunks.approvalEligible}/${i.hunks.total}`).join("; "));
    if (awaiting) {
      await check(S, "GET /runs/:id ×5 (hunks, claims, diffs, gate)", async () => {
        let hunks = 0;
        let claims = 0;
        const out: Record<string, unknown>[] = [];
        for (const r of awaiting) {
          const { body, ms } = await get<RunView & { pageDiff: { diff: string; applyErrors: unknown[] }; approval: { source: string } }>(`/runs/${r.id}`);
          hunks += body.hunks.length;
          claims += body.hunks.reduce((n, h) => n + h.claims.length, 0);
          assert(body.pageDiff.diff.length > 0, `run ${r.id}: empty page diff`);
          assert(body.approval.source === "feedback.runApprovalEligibility", "gate source mismatch");
          out.push({ runId: r.id, url: r.page.url, hunks: body.hunks.length, eligible: body.approval.eligible, blocked: body.approval.blocked, applyErrors: body.pageDiff.applyErrors.length, ms });
          await get(`/runs/${r.id}/steps`);
          const pubs = await get<{ items: unknown[] }>(`/runs/${r.id}/publications`);
          assert(pubs.body.items.length === 0, "seeded run has publications");
          await get(`/runs/${r.id}/preview`, [422]); // nothing approved: refused, no adapter call
        }
        assert(hunks === 19, `expected 19 hunks, got ${hunks}`);
        report.readOnly.runs = out;
        return { hunks, claims };
      }, (v) => `${v.hunks} hunks, ${v.claims} claims; preview refuses with nothing approved (422)`);
    }

    await check(S, "GET brand / versions / facts / locked / banned / rules", async () => {
      const brand = await get<Record<string, unknown>>(`/workspaces/${ws}/brand`);
      const versions = await get<{ items: { version: number; active: boolean }[] }>(`/workspaces/${ws}/brand/versions`);
      const facts = await get<{ total: number }>(`/workspaces/${ws}/brand/facts?q=integration&limit=5`);
      const allFacts = await get<{ total: number }>(`/workspaces/${ws}/brand/facts?limit=1`);
      await get(`/workspaces/${ws}/brand/locked`);
      await get(`/workspaces/${ws}/brand/banned-claims`);
      const rules = await get<{ items: unknown[] }>(`/workspaces/${ws}/rules`);
      assert(versions.body.items.length === 1 && allFacts.body.total === 607, "brand mismatch");
      return { keys: Object.keys(brand.body).length, facts: allFacts.body.total, search: facts.body.total, rules: rules.body.items.length };
    }, (v) => `${v.facts} facts, ${v.search} match "integration", ${v.rules} rules`);
    await check(S, "GET aeo (8 prompts × 2 engines × 3 samples, filtered competitors)", async () => {
      const { body, ms } = await get<{ dimensions: { prompts: number; engineSlots: number; samplesPerSlot: number }; summary: Record<string, unknown> }>(`/workspaces/${ws}/aeo`);
      const d = body.dimensions;
      assert(d.prompts === 8 && d.engineSlots === 2 && d.samplesPerSlot === 3, `dimensions ${JSON.stringify(d)}`);
      assert("excludedNonCompetitors" in body.summary, "summary lacks excludedNonCompetitors");
      return ms;
    }, (ms) => `${ms} ms`);
    await check(S, "GET priorities (gscMode label)", async () => {
      const { body, ms } = await get<{ gscModeLabel: string; selected: { url: string }[]; ranked: unknown[] }>(`/workspaces/${ws}/priorities?limit=5`);
      assert(body.gscModeLabel === "Fixture Replay" || body.gscModeLabel === "Live GSC OAuth", "missing gsc label");
      assert(body.ranked.length > 0, "nothing ranked");
      report.readOnly.priorities = { label: body.gscModeLabel, selected: body.selected.map((s) => s.url), ms };
      return { label: body.gscModeLabel, n: body.selected.length, ms };
    }, (v) => `${v.label}, ${v.n} selected, ${v.ms} ms`);
    await check(S, "GET costs by purpose / page / prompt", async () => {
      const byPurpose = await get<{ totals: { costUsd: number; calls: number } }>(`/workspaces/${ws}/costs?groupBy=purpose`);
      await get(`/workspaces/${ws}/costs?groupBy=page`);
      await get(`/workspaces/${ws}/costs?groupBy=prompt`);
      report.readOnly.costs = byPurpose.body.totals;
      return byPurpose.body.totals;
    }, (t) => `$${t.costUsd.toFixed(2)} over ${t.calls} calls`);
    await check(S, "GET cooldowns / reliability / schedule / cms health / gsc status", async () => {
      await get(`/workspaces/${ws}/cooldowns`);
      const rel = await get<{ worker: { available: boolean } }>(`/workspaces/${ws}/reliability`);
      const sched = await get<{ enabled: boolean }>(`/workspaces/${ws}/schedule`);
      const cms = await get<{ activeAdapter: string; adapters: { adapterType: string; ok: boolean }[] }>(`/workspaces/${ws}/cms/health`);
      const gsc = await get<{ label: string }>(`/workspaces/${ws}/gsc/status`);
      return `worker ${rel.body.worker.available ? "available" : "unavailable"}, schedule ${sched.body.enabled ? "on" : "off"}, cms ${cms.body.adapters.map((a) => `${a.adapterType}:${a.ok}`).join(",")}, ${gsc.body.label}`;
    }, (s) => s);
    await check(S, "GET evals golden / rounds / negative-controls / cases / runs", async () => {
      const golden = await get<Record<string, unknown>>(`/workspaces/${ws}/evals/golden`);
      const rounds = await get<{ rounds: unknown[] }>("/evals/rounds");
      await get(`/workspaces/${ws}/evals/negative-controls`);
      const cases = await get<{ items: unknown[] }>(`/workspaces/${ws}/evals/cases`);
      await get(`/workspaces/${ws}/evals/runs`);
      return `${Object.keys(golden.body).length} golden keys, ${rounds.body.rounds.length} rounds, ${cases.body.items.length} cases`;
    }, (s) => s);
    await check(S, "GET webhook-receiver deliveries (read)", async () => (await get<{ items: unknown[] }>(`/webhook-receiver/deliveries?workspaceId=${ws}`)).body.items.length, (n) => `${n} deliveries`);
    await check(S, "SSE connect", async () => {
      const c = openSse(ws);
      try {
        await Promise.race([c.connected, sleep(5000).then(() => Promise.reject(new Error("no ': connected' within 5 s")))]);
      } finally {
        c.close();
      }
      report.sse.seededConnected = true;
      return true;
    });

    /* ---------------- 2. mutating flow in a disposable clone ---------------- */
    log("MUTATING flow in a disposable clone workspace");
    const F = "clone";
    const clone = await must(F, "create clone workspace (SQL copy)", () => createClone(seededId), (c) => `${c.id} ${c.siteUrl}: ${c.pageIdByUrl.size} pages, ${c.facts} facts, ${c.gscRows} GSC rows`);
    cloneId = clone.id;
    report.flow.cloneWorkspaceId = clone.id;
    report.flow.cloneSiteUrl = clone.siteUrl;

    const target = await must(F, "pick a real blog page", async () => {
      const pick = await pickPage(seededId, new Set(seededRuns.map((r) => r.pageId)));
      const pageId = clone.pageIdByUrl.get(pick.url);
      assert(pageId, "picked page missing from the clone");
      return { ...pick, pageId };
    }, (p) => `${p.url} (${p.wordCount} words; ${p.candidates} candidates)`);
    report.flow.page = target;

    cloneSse = openSse(clone.id);
    await must(F, "SSE connect (clone)", async () => {
      await Promise.race([cloneSse!.connected, sleep(5000).then(() => Promise.reject(new Error("no ': connected' within 5 s")))]);
      return true;
    });

    // crawl the one page (real polite fetch of maintouch.com)
    const crawlStart = Date.now();
    const crawl = await must(F, "POST crawl {urls:[page]}", async () => {
      const { body } = await http<{ jobId: string | null; urls: string[] }>("POST", `/workspaces/${clone.id}/crawl`, { body: { urls: [target.url] }, expect: [202] });
      return body;
    }, (b) => `job ${b.jobId}`);
    report.flow.crawlJobId = crawl.jobId;
    await must(F, "crawl finished", async () => {
      const deadline = Date.now() + CRAWL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const ev = cloneSse!.events.find((e) => e.type === "crawl" && (e.status === "finished" || e.status === "failed"));
        if (ev?.status === "failed") throw new Error(`crawl failed: ${String(ev.error)}`);
        if (ev) return Date.now() - crawlStart;
        const { body } = await get<{ page: { lastCrawledAt: string | null } }>(`/workspaces/${clone.id}/pages/${target.pageId}`);
        if (body.page.lastCrawledAt && new Date(body.page.lastCrawledAt).getTime() >= crawlStart - 1000) return Date.now() - crawlStart;
        await sleep(2000);
      }
      throw new Error(`crawl did not finish within ${CRAWL_TIMEOUT_MS / 1000}s`);
    }, (ms) => `${ms} ms`);
    report.timings.crawlMs = Date.now() - crawlStart;

    // refresh → awaiting_approval (real LLM)
    const refreshStart = Date.now();
    const started = await must(F, "POST refresh {pageId}", async () => {
      const { body } = await http<{ started: { runId: string; priority: unknown }[]; warnings: string[] }>("POST", `/workspaces/${clone.id}/refresh`, {
        body: { pageId: target.pageId },
        expect: [202],
      });
      assert(body.started[0], "no run started");
      return body;
    }, (b) => `run ${b.started[0]!.runId}${b.warnings.length ? ` (warnings: ${b.warnings.join("; ")})` : ""}`);
    const runId = started.started[0]!.runId;
    report.flow.runId = runId;
    const detail = await must(F, `run reaches awaiting_approval (≤ ${REFRESH_TIMEOUT_MS / 60_000} min)`, () => waitForRun(runId, ["awaiting_approval"], REFRESH_TIMEOUT_MS), () => `${Math.round((Date.now() - refreshStart) / 1000)} s`);
    report.timings.refreshToAwaitingMs = Date.now() - refreshStart;
    report.flow.hunks = detail.hunks.map((h) => ({
      id: h.id,
      ordinal: h.ordinal,
      changeType: h.changeType,
      eligible: h.approvalEligibility.eligible,
      reasons: h.approvalEligibility.reasons,
      judge: h.judgeVerdict?.verdict ?? null,
      claims: h.claims.length,
    }));
    report.flow.eval = detail.eval;
    report.flow.claimSummary = detail.claimSummary;
    record(F, "draft", "PASS", 0, `${detail.hunks.length} hunks, ${detail.approval.eligible} eligible / ${detail.approval.blocked} blocked, judge ${detail.eval?.overallScore ?? "n/a"}`);

    // choose the hunk to reject: an ineligible one if any, else the last eligible one (keeping ≥1 to publish)
    const eligible = detail.hunks.filter((h) => h.approvalEligibility.eligible);
    const ineligible = detail.hunks.filter((h) => !h.approvalEligibility.eligible);
    const toReject = ineligible[0] ?? (eligible.length >= 2 ? eligible[eligible.length - 1] : undefined);
    let ruleId: string | null = null;
    let evalCaseId: string | null = null;
    let ruleType: string | null = null;
    if (!toReject) {
      record(F, "reject one hunk", "SKIP", 0, "only one hunk, and it is needed for the publish");
    } else {
      const reason = rejectionReasonFor(toReject);
      const phrase = reason === "unverified_claim" || reason === "factual_error" ? addedPhrase(toReject) : null;
      const note = phrase ? `m2-smoke: we cannot back "${phrase}" with a Brand Fact.` : "m2-smoke: rejected to exercise the feedback loop.";
      const rej = await must(F, `reject hunk ${toReject.ordinal} (${reason})`, async () => {
        const { body } = await http<{ rule: { id: string; ruleType: string; ruleText: string; rulePayload: { op: string } }; evalCase: { id: string } }>(
          "POST",
          `/runs/${runId}/hunks/${toReject.id}/review`,
          { body: { action: "reject", reason, note } },
        );
        assert(body.rule && body.evalCase, "reject did not return a rule + eval case");
        return body;
      }, (b) => `rule ${b.rule.ruleType} (${b.rule.rulePayload.op}): ${b.rule.ruleText.slice(0, 120)}`);
      ruleId = rej.rule.id;
      ruleType = rej.rule.rulePayload.op;
      evalCaseId = rej.evalCase.id;
      report.flow.rejected = { hunkId: toReject.id, reason, note, ruleId, ruleType, evalCaseId };
      await must(F, "rule + regression case visible via routes", async () => {
        const rules = await get<{ items: { id: string }[] }>(`/workspaces/${clone.id}/rules?status=pending`);
        const cases = await get<{ items: { id: string }[] }>(`/workspaces/${clone.id}/evals/cases?kind=regression`);
        assert(rules.body.items.some((r) => r.id === ruleId), "rule not listed");
        assert(cases.body.items.some((c) => c.id === evalCaseId), "eval case not listed");
        return true;
      });
      const acc = await must(F, "accept rule → brand profile v2", async () => {
        const { body } = await http<{ profile: { id: string; version: number } }>("POST", `/rules/${ruleId}/accept`);
        const versions = await get<{ items: { version: number; active: boolean }[] }>(`/workspaces/${clone.id}/brand/versions`);
        const active = versions.body.items.find((v) => v.active);
        assert(active?.version === body.profile.version, "active version mismatch");
        return body.profile;
      }, (p) => `v${p.version}`);
      report.flow.profileAfterAccept = acc;
    }

    // approve: bulk (gate) first; override only when allowed and nothing is clean
    const bulk = await must(F, "bulk-approve (gate)", async () => (await http<{ approved: string[]; refused: { hunkId: string; reasons: string[] }[] }>("POST", `/runs/${runId}/bulk-approve`, { body: {} })).body, (b) => `${b.approved.length} approved, ${b.refused.length} refused`);
    report.flow.bulkApprove = bulk;
    if (bulk.approved.length === 0) {
      const fallback = ineligible.find((h) => h.id !== toReject?.id && h.invariantsPassed);
      if (process.env.SMOKE_ALLOW_OVERRIDE === "1" && fallback) {
        await must(F, "override-approve one hunk (SMOKE_ALLOW_OVERRIDE=1)", async () => (await http("POST", `/runs/${runId}/bulk-approve`, { body: { hunkIds: [fallback.id], override: true } })).body);
        record(F, "override", "WARN", 0, `published hunk ${fallback.ordinal} via override: ${fallback.approvalEligibility.reasons.join("; ")}`);
      } else {
        throw new FlowAbort("no clean-approvable hunk to publish (set SMOKE_ALLOW_OVERRIDE=1 to override-approve one that passes invariants)");
      }
    }

    // preview → publish → published
    await must(F, "GET preview", async () => {
      const { body } = await get<{ ok: boolean; problems: string[]; mode: string; diff: string }>(`/runs/${runId}/preview?adapter=github_pr`);
      assert(body.ok, `preview problems: ${body.problems.join("; ")}`);
      return body;
    }, (b) => `${b.mode}, ${b.diff.split("\n").length} diff lines`);
    const publishStart = Date.now();
    const pub = await must(F, "POST publish (202)", async () => (await http<{ idempotencyKey: string; jobId: string; state: string; alreadyPublished: boolean }>("POST", `/runs/${runId}/publish`, { body: { adapterType: "github_pr" }, expect: [202] })).body, (b) => `key ${b.idempotencyKey}`);
    report.flow.publishRequest = pub;
    await must(F, "run reaches published", () => waitForRun(runId, ["published"], PUBLISH_TIMEOUT_MS), () => `${Math.round((Date.now() - publishStart) / 1000)} s`);
    report.timings.publishMs = Date.now() - publishStart;
    const origin = mirrorPaths(DEFAULT_MIRROR_ROOT, clone.id).origin;
    const pubRow = await must(F, "publication + git mirror", async () => {
      const { body } = await get<{ items: { id: string; status: string; externalRef: string; idempotencyKey: string }[] }>(`/runs/${runId}/publications`);
      assert(body.items.length === 1, `expected 1 publication, got ${body.items.length}`);
      const p = body.items[0]!;
      const logLines = await git(["--git-dir", origin, "log", "--oneline", "-3", "main"]);
      const diffstat = await git(["--git-dir", origin, "diff", "--stat", `${p.externalRef}^1`, p.externalRef]);
      console.log(`\n    git log --oneline -3 (mirror):\n${logLines.replace(/^/gm, "      ")}\n    diffstat:\n${diffstat.replace(/^/gm, "      ")}\n`);
      report.flow.publication = { ...p, gitLog: logLines.split("\n"), diffstat };
      return p;
    }, (p) => `merge ${p.externalRef.slice(0, 12)}`);

    await must(F, "duplicate publish request → no second publication", async () => {
      const { status, body } = await http<{ alreadyPublished: boolean; state: string }>("POST", `/runs/${runId}/publish`, { body: { adapterType: "github_pr" }, expect: [200, 409] });
      assert(body.alreadyPublished === true, "duplicate request was not recognized");
      await sleep(3000);
      const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId))) as [{ n: number }];
      assert(n === 1, `expected exactly 1 cms_publications row, found ${n}`);
      report.flow.duplicatePublish = { status, alreadyPublished: body.alreadyPublished, publications: n };
      return n;
    }, (n) => `HTTP 200 alreadyPublished, ${n} publication row`);

    const rollbackStart = Date.now();
    await must(F, "rollback → revert commit + rolled_back", async () => {
      const { body } = await http<{ status: string; rollbackRef: string; duplicate: boolean }>("POST", `/runs/${runId}/rollback`, { body: {} });
      assert(body.status === "rolled_back" && !body.duplicate, `unexpected rollback outcome ${JSON.stringify(body)}`);
      const head = await git(["--git-dir", origin, "log", "-1", "--format=%H%n%s", "main"]);
      assert(head.includes(body.rollbackRef) && /^Revert "/m.test(head), `HEAD is not the revert commit: ${head}`);
      const pubs = await get<{ items: { status: string }[] }>(`/runs/${runId}/publications`);
      assert(pubs.body.items[0]?.status === "rolled_back", "publication not rolled_back");
      const logAfter = await git(["--git-dir", origin, "log", "--oneline", "-3", "main"]);
      console.log(`\n    git log --oneline -3 after rollback:\n${logAfter.replace(/^/gm, "      ")}\n`);
      report.flow.rollback = { rollbackRef: body.rollbackRef, gitLog: logAfter.split("\n") };
      return body.rollbackRef;
    }, (ref) => `revert ${ref.slice(0, 12)}`);
    report.timings.rollbackMs = Date.now() - rollbackStart;
    void pubRow;

    if (ruleId && evalCaseId) {
      await check(F, "regressions eval: accepted rule's case", async () => {
        const { body } = await http<{ id: string; passed: boolean; results: { regressions?: { caseId: string; status: string; caughtBy: string[] }[] } }>(
          "POST",
          `/workspaces/${clone.id}/evals/run`,
          { body: { suites: ["regressions", "invariants"] } },
        );
        const mine = body.results.regressions?.find((r) => r.caseId === evalCaseId);
        assert(mine, "the rule's regression case is missing from the eval");
        const deterministic = ruleType === "add_banned_claim" || ruleType === "add_locked_section" || ruleType === "add_locked_page";
        if (deterministic) assert(mine.status === "caught_deterministically", `expected caught_deterministically, got ${mine.status}`);
        report.flow.evalRun = { suiteRunId: body.id, passed: body.passed, regression: mine };
        return mine;
      }, (m) => `${m.status}${m.caughtBy.length ? ` by ${m.caughtBy.join(",")}` : ""}`);
    } else {
      record(F, "regressions eval", "SKIP", 0, "no rule was created");
    }

    await check(F, "SSE events during the flow", async () => {
      await sleep(1000);
      const evs = cloneSse!.events;
      const counts: Record<string, number> = {};
      for (const e of evs) counts[String(e.type)] = (counts[String(e.type)] ?? 0) + 1;
      const transitions = evs.filter((e) => e.type === "run.state" && e.runId === runId).map((e) => `${String(e.from)}→${String(e.to)}`);
      report.sse.cloneEventCounts = counts;
      report.sse.runStateTransitions = transitions;
      for (const t of ["evaluating→awaiting_approval", "awaiting_approval→publishing", "publishing→published"]) assert(transitions.includes(t), `missing run.state ${t}`);
      assert(counts.rollback, "no rollback event");
      return counts;
    }, (c) => JSON.stringify(c));
    await check(F, "costs of the clone run", async () => {
      const { body } = await get<{ totals: { costUsd: number; calls: number }; groups: { key: string | null; costUsd: number; calls: number }[] }>(`/workspaces/${clone.id}/costs?groupBy=purpose`);
      report.flow.costs = { totals: body.totals, byPurpose: body.groups.map((g) => ({ purpose: g.key, costUsd: g.costUsd, calls: g.calls })) };
      return body.totals;
    }, (t) => `$${t.costUsd.toFixed(4)} over ${t.calls} LLM calls`);
  } catch (err) {
    if (!(err instanceof FlowAbort)) record("flow", "unexpected error", "FAIL", 0, err instanceof Error ? (err.stack ?? err.message) : String(err));
    else log(`flow aborted: ${err.message}`);
  } finally {
    cloneSse?.close();
    if (cloneId) {
      await check("cleanup", "delete clone workspace + mirror", async () => {
        await deleteClone(cloneId!, seededId);
        const [left] = await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, [cloneId!]));
        assert(!left, "clone still present");
        return true;
      });
    }
    await stopServer(server).catch((e: unknown) => record("cleanup", "stop spawned API", "FAIL", 0, String(e)));
    report.seeded.after = await snapshot(seededId);
    const diff = Object.keys(report.seeded.before).filter((k) => report.seeded.before[k] !== report.seeded.after[k]);
    report.seeded.diff = diff.map((k) => `${k}: ${report.seeded.before[k]} → ${report.seeded.after[k]}`);
    report.seeded.unchanged = diff.length === 0;
    record("seeded", "seeded workspace unchanged (before/after snapshot)", diff.length ? "FAIL" : "PASS", 0, diff.length ? report.seeded.diff.join("; ") : `${Object.keys(report.seeded.before).length} tables/hashes identical`);
  }

  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - t0;
  const failed = report.checks.filter((c) => c.status === "FAIL");
  report.result = failed.length ? "FAIL" : "PASS";
  await mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  const by = (s: Status) => report.checks.filter((c) => c.status === s).length;
  console.log(
    `\nM2 smoke ${report.result}: ${by("PASS")} pass, ${by("FAIL")} fail, ${by("WARN")} warn, ${by("SKIP")} skip in ${Math.round(report.durationMs / 1000)} s → ${REPORT_PATH}`,
  );
  if (failed.length) {
    for (const f of failed) console.log(`  FAIL [${f.section}] ${f.name}: ${f.detail.split("\n")[0]}`);
    if (report.serverLog) console.log(`  server log: ${report.serverLog}`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
