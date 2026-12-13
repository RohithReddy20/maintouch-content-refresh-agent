/**
 * Milestone 1 — real end-to-end pipeline against https://maintouch.com.
 *
 *   pnpm --filter @maintouch/api run m1:run [--stages crawl,brand,aeo,gsc,refresh,artifacts] [--fresh]
 *
 * Stages are idempotent and resumable: by default a stage whose output already exists in Postgres
 * (fresh crawl < 24h, active brand profile, complete AEO batch, open refresh runs) is reused rather
 * than recomputed. `--fresh` forces every selected stage to recompute.
 *
 * Every LLM call goes through a real provider (AnthropicProvider when ANTHROPIC_API_KEY is set,
 * otherwise CliProvider). MockProvider is refused outside tests.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { TERMINAL_RUN_STATES } from "@maintouch/shared";
import { closeDb, getDb, type Db } from "../db/client.js";
import { runMigrations } from "../db/migrate.js";
import * as s from "../db/schema.js";
import { ensureWorkspace } from "../db/workspace.js";
import { crawlSite, storeParsedPage } from "../crawler/crawl.js";
import { PoliteFetcher } from "../crawler/fetcher.js";
import { parsePage } from "../crawler/parse.js";
import { extractBrandContext } from "../brand/extract.js";
import { createAnswerEngines, createLlmProvider, describeProviderSelection } from "../llm/index.js";
import { DbLedgerSink } from "../llm/ledger.js";
import { generateAeoPrompts } from "../aeo/prompts.js";
import { runAeoProbes } from "../aeo/probe.js";
import { aeoSummary } from "../aeo/stability.js";
import { seedGscFixture } from "../gsc/fixture.js";
import { prioritizeCandidates } from "../prioritize/prioritize.js";
import { createRefreshRun, transition } from "../refresh/state-machine.js";
import { executeRefreshRun } from "../refresh/pipeline.js";
import { buildGoldenSet, writeGoldenSet } from "../evals/golden.js";
import { computeM1Metrics } from "../evals/metrics.js";
import { runNegativeControls } from "../evals/negative-controls.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const evalsDir = path.join(repoRoot, "evals");

const SITE = { siteUrl: "https://maintouch.com", name: "Maintouch", sitemapUrl: "https://maintouch.com/sitemap.xml" };
const ALL_STAGES = ["crawl", "brand", "aeo", "gsc", "refresh", "artifacts"] as const;
type Stage = (typeof ALL_STAGES)[number];

const PROMPT_COUNT = 8;
const RUNS_PER_PROMPT = 3;
const PAGES_TO_REFRESH = 5;
const SUPERSEDED = "superseded by a newer M1 eval round (--fresh)";

function parseArgs(argv: string[]): { stages: Set<Stage>; fresh: boolean; refreshConcurrency: number } {
  let stages = new Set<Stage>(ALL_STAGES);
  let fresh = false;
  let refreshConcurrency = 2;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fresh") fresh = true;
    else if (a === "--stages") {
      const list = (argv[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      for (const x of list) if (!(ALL_STAGES as readonly string[]).includes(x)) throw new Error(`unknown stage ${x}`);
      stages = new Set(list as Stage[]);
    } else if (a === "--refresh-concurrency") refreshConcurrency = Number(argv[++i] ?? "2");
  }
  return { stages, fresh, refreshConcurrency };
}

const t0 = Date.now();
function log(msg: string): void {
  const secs = ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
  console.log(`[m1 ${secs}s] ${msg}`);
}

async function countRows(db: Db, table: PgTable, where?: SQL): Promise<number> {
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(table).where(where);
  return rows[0]?.n ?? 0;
}

async function stageCrawl(db: Db, workspaceId: string, fresh: boolean): Promise<void> {
  const [ws] = await db.select().from(s.workspaces).where(eq(s.workspaces.id, workspaceId));
  const blogCount = await countRows(db, s.pages, and(eq(s.pages.workspaceId, workspaceId), eq(s.pages.pageType, "blog")));
  const fresh24h = ws?.lastCrawlAt && Date.now() - ws.lastCrawlAt.getTime() < 24 * 3600 * 1000;
  if (!fresh && fresh24h && blogCount >= 25) {
    log(`crawl: reusing crawl from ${ws?.lastCrawlAt?.toISOString()} (${blogCount} blog pages)`);
    return;
  }
  log("crawl: fetching sitemap + pages from https://maintouch.com (robots-respecting, 1 req at a time)");
  const report = await crawlSite(db, workspaceId, { log: (m: string) => log(`crawl: ${m}`) });
  log(`crawl: done ${JSON.stringify({ ...report, failed: report.failed.length })}`);
  if (report.failed.length) log(`crawl: failures ${JSON.stringify(report.failed.slice(0, 10))}`);
}

async function stageBrand(db: Db, llm: ReturnType<typeof createLlmProvider>, workspaceId: string, fresh: boolean): Promise<void> {
  const active = await db
    .select({ id: s.brandProfiles.id })
    .from(s.brandProfiles)
    .where(and(eq(s.brandProfiles.workspaceId, workspaceId), eq(s.brandProfiles.active, true)));
  const facts = await countRows(db, s.brandFacts, eq(s.brandFacts.workspaceId, workspaceId));
  if (!fresh && active.length > 0 && facts > 0) {
    log(`brand: reusing active brand profile ${active[0]?.id} (${facts} facts)`);
    return;
  }
  log("brand: extracting Brand Fact Store + Brand Profile from crawled product/platform/customer pages");
  const res = await extractBrandContext(db, llm, workspaceId, { log: (m: string) => log(`brand: ${m}`) });
  log(`brand: done ${JSON.stringify(res)}`);
}

/** Returns the AEO batch id used for prioritization. */
async function stageAeo(db: Db, llm: ReturnType<typeof createLlmProvider>, workspaceId: string, fresh: boolean): Promise<string> {
  let prompts = await db
    .select()
    .from(s.aeoPrompts)
    .where(and(eq(s.aeoPrompts.workspaceId, workspaceId), eq(s.aeoPrompts.active, true)));
  if (fresh || prompts.length !== PROMPT_COUNT) {
    log(`aeo: generating ${PROMPT_COUNT} high-intent buyer prompts from the brand profile`);
    await generateAeoPrompts(db, llm, workspaceId, { count: PROMPT_COUNT });
    prompts = await db
      .select()
      .from(s.aeoPrompts)
      .where(and(eq(s.aeoPrompts.workspaceId, workspaceId), eq(s.aeoPrompts.active, true)));
  } else {
    log(`aeo: reusing ${prompts.length} active prompts`);
  }
  for (const p of prompts) log(`aeo: prompt [${p.intent}] ${p.text}`);

  const promptIds = prompts.map((p) => p.id);
  // Resume the latest batch over the current prompt set if it isn't complete yet.
  const [latest] = await db
    .select({ batchId: s.aeoProbeRuns.batchId })
    .from(s.aeoProbeRuns)
    .where(and(eq(s.aeoProbeRuns.workspaceId, workspaceId), inArray(s.aeoProbeRuns.promptId, promptIds)))
    .orderBy(desc(s.aeoProbeRuns.createdAt))
    .limit(1);
  const engines = createAnswerEngines({ ledger: new DbLedgerSink(db) });
  const expected = PROMPT_COUNT * engines.length * RUNS_PER_PROMPT;
  if (latest && !fresh) {
    const ok = await countRows(
      db,
      s.aeoProbeRuns,
      and(eq(s.aeoProbeRuns.batchId, latest.batchId), eq(s.aeoProbeRuns.status, "ok")),
    );
    if (ok >= expected) {
      log(`aeo: reusing complete probe batch ${latest.batchId} (${ok}/${expected} ok)`);
      return latest.batchId;
    }
    log(`aeo: resuming batch ${latest.batchId} (${ok}/${expected} ok so far)`);
    const r = await runAeoProbes(db, engines, workspaceId, {
      runsPerPrompt: RUNS_PER_PROMPT,
      concurrency: 5,
      llm,
      resumeBatchId: latest.batchId,
      log: (m: string) => log(`aeo: ${m}`),
    });
    log(`aeo: done ${JSON.stringify(r)}`);
    return r.batchId;
  }
  log(`aeo: probing ${PROMPT_COUNT} prompts × ${engines.length} engines × ${RUNS_PER_PROMPT} runs = ${expected} real probes`);
  const r = await runAeoProbes(db, engines, workspaceId, {
    runsPerPrompt: RUNS_PER_PROMPT,
    concurrency: 5,
    llm,
    log: (m: string) => log(`aeo: ${m}`),
  });
  log(`aeo: done ${JSON.stringify(r)}`);
  return r.batchId;
}

async function latestBatchId(db: Db, workspaceId: string): Promise<string> {
  const [latest] = await db
    .select({ batchId: s.aeoProbeRuns.batchId })
    .from(s.aeoProbeRuns)
    .innerJoin(s.aeoPrompts, eq(s.aeoPrompts.id, s.aeoProbeRuns.promptId))
    .where(and(eq(s.aeoProbeRuns.workspaceId, workspaceId), eq(s.aeoPrompts.active, true)))
    .orderBy(desc(s.aeoProbeRuns.createdAt))
    .limit(1);
  if (!latest) throw new Error("no AEO probe batch found — run the aeo stage first");
  return latest.batchId;
}

/** Re-fetch + re-parse a single page (robots-respecting) so a stale snapshot never blocks other in-flight runs. */
async function recrawlOne(db: Db, workspaceId: string, url: string): Promise<void> {
  const fetcher = new PoliteFetcher();
  await fetcher.assertAllowed(url);
  const res = await fetcher.fetch(url);
  if (!res.ok) throw new Error(`recrawl of ${url} failed with HTTP ${res.status}`);
  const parsed = parsePage(res.body, url, SITE.siteUrl);
  const [existing] = await db
    .select({ lastmod: s.pages.sitemapLastmod })
    .from(s.pages)
    .where(and(eq(s.pages.workspaceId, workspaceId), eq(s.pages.url, parsed.url)));
  await storeParsedPage(db, workspaceId, parsed, {
    httpStatus: res.status,
    rawHtmlBytes: res.bytes,
    sitemapLastmod: existing?.lastmod?.toISOString() ?? null,
    crawledAt: new Date(),
  });
}

async function stageRefresh(
  db: Db,
  llm: ReturnType<typeof createLlmProvider>,
  workspaceId: string,
  batchId: string,
  fresh: boolean,
  concurrency: number,
): Promise<string[]> {
  const terminal = [...TERMINAL_RUN_STATES];
  const open = await db
    .select()
    .from(s.refreshRuns)
    .where(
      and(
        eq(s.refreshRuns.workspaceId, workspaceId),
        eq(s.refreshRuns.trigger, "m1_eval"),
        notInArray(s.refreshRuns.state, terminal),
      ),
    );

  let runIds: string[];
  if (fresh && open.length) {
    // Superseded drafts are rejected through the state machine (awaiting_approval → rejected), never deleted:
    // they stay queryable as the previous eval round.
    log(`refresh: --fresh: rejecting ${open.length} open m1 runs as superseded by this eval round`);
    for (const r of open) {
      if (r.state === "awaiting_approval") {
        await transition(db, r.id, "awaiting_approval", "rejected", { error: SUPERSEDED });
      } else {
        await transition(db, r.id, r.state, "failed", { error: SUPERSEDED });
      }
    }
  }
  if (!fresh && open.length >= PAGES_TO_REFRESH) {
    runIds = open.slice(0, PAGES_TO_REFRESH).map((r) => r.id);
    log(`refresh: resuming ${runIds.length} existing m1 runs`);
  } else {
    log("refresh: prioritizing blog candidates (GSC fixture replay + AEO gap + staleness; lock/cooldown/run-lock/cannibalization guards)");
    const { selected, ranked } = await prioritizeCandidates(db, workspaceId, { batchId, limit: PAGES_TO_REFRESH, scope: "blogs" });
    log(`refresh: ranked ${ranked.length} blog candidates, ${ranked.filter((r) => r.breakdown.excluded).length} excluded`);
    for (const r of ranked.slice(0, 12)) {
      log(
        `refresh:   ${r.score.toFixed(3)} ${r.breakdown.excluded ? "EXCLUDED " : ""}${r.url} ` +
          `(gsc=${r.breakdown.gscDecay.toFixed(2)} sd=${r.breakdown.strikingDistance.toFixed(2)} aeo=${r.breakdown.aeoGap.toFixed(2)} stale=${r.breakdown.staleness.toFixed(2)})` +
          (r.breakdown.exclusionReasons.length ? ` [${r.breakdown.exclusionReasons.join("; ")}]` : ""),
      );
    }
    if (selected.length < PAGES_TO_REFRESH) throw new Error(`prioritizer selected only ${selected.length} pages`);
    const [profile] = await db
      .select({ id: s.brandProfiles.id })
      .from(s.brandProfiles)
      .where(and(eq(s.brandProfiles.workspaceId, workspaceId), eq(s.brandProfiles.active, true)));
    runIds = [];
    for (const sel of selected) {
      const id = await createRefreshRun(db, {
        workspaceId,
        pageId: sel.pageId,
        trigger: "m1_eval",
        priorityScore: sel.score,
        priorityBreakdown: sel.breakdown,
        brandProfileId: profile?.id,
      });
      runIds.push(id);
      log(`refresh: queued run ${id} for ${sel.url} (score ${sel.score.toFixed(3)})`);
    }
  }

  // Drive each run through the durable state machine until awaiting_approval.
  const queue = [...runIds];
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const [run] = await db.select().from(s.refreshRuns).where(eq(s.refreshRuns.id, id));
      const [page] = run ? await db.select({ url: s.pages.url }).from(s.pages).where(eq(s.pages.id, run.pageId)) : [];
      log(`refresh: executing run ${id} (${page?.url}) from state ${run?.state}`);
      try {
        const res = await executeRefreshRun(db, llm, id, {
          recrawl: async (url: string) => {
            log(`refresh: snapshot stale for ${url}; re-fetching that single page`);
            await recrawlOne(db, workspaceId, url);
          },
          log: (m: string) => log(`refresh[${id.slice(0, 8)}]: ${m}`),
        });
        log(`refresh: run ${id} → ${res.state}${res.error ? ` (error: ${res.error})` : ""}`);
      } catch (err) {
        log(`refresh: run ${id} FAILED: ${(err as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
  return runIds;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (process.env.LLM_PROVIDER === "mock") throw new Error("MockProvider is test-only; refusing to run M1 with LLM_PROVIDER=mock");

  log(`provider: ${describeProviderSelection()}`);
  log("db: applying migrations");
  await runMigrations();
  const db = getDb();
  const ledger = new DbLedgerSink(db);
  const llm = createLlmProvider({ ledger });
  const { id: workspaceId } = await ensureWorkspace(db, SITE);
  log(`workspace ${workspaceId} (${SITE.siteUrl})`);

  if (args.stages.has("crawl")) await stageCrawl(db, workspaceId, args.fresh);
  if (args.stages.has("brand")) await stageBrand(db, llm, workspaceId, args.fresh);
  let batchId: string | undefined;
  if (args.stages.has("aeo")) batchId = await stageAeo(db, llm, workspaceId, args.fresh);
  if (args.stages.has("gsc")) {
    const r = await seedGscFixture(db, workspaceId, { seed: "maintouch-m1" });
    log(`gsc: seeded Fixture Replay dataset (${r.rows} rows over ${r.pages} real blog URLs; source=fixture_replay)`);
  }
  let runIds: string[] = [];
  if (args.stages.has("refresh")) {
    batchId ??= await latestBatchId(db, workspaceId);
    runIds = await stageRefresh(db, llm, workspaceId, batchId, args.fresh, args.refreshConcurrency);
  }
  if (args.stages.has("artifacts")) {
    batchId ??= await latestBatchId(db, workspaceId);
    if (!runIds.length) {
      const rows = await db
        .select({ id: s.refreshRuns.id })
        .from(s.refreshRuns)
        .where(
          and(
            eq(s.refreshRuns.workspaceId, workspaceId),
            eq(s.refreshRuns.trigger, "m1_eval"),
            or(isNull(s.refreshRuns.error), ne(s.refreshRuns.error, SUPERSEDED)),
          ),
        )
        .orderBy(desc(s.refreshRuns.createdAt))
        .limit(PAGES_TO_REFRESH);
      runIds = rows.map((r) => r.id);
    }
    await mkdir(evalsDir, { recursive: true });
    const golden = await buildGoldenSet(db, runIds);
    await writeGoldenSet(path.join(evalsDir, "golden-set.json"), golden);
    const metrics = await computeM1Metrics(db, { workspaceId, runIds, aeoBatchId: batchId });
    const aeo = await aeoSummary(db, batchId);
    await writeFile(path.join(evalsDir, "metrics.json"), JSON.stringify({ metrics, aeo }, null, 2) + "\n");
    const controls = await runNegativeControls(db, runIds);
    await writeFile(path.join(evalsDir, "negative-controls.json"), JSON.stringify(controls, null, 2) + "\n");
    log(
      `artifacts: negative controls detected ${controls.overall.detected}/${controls.overall.attempts} injected corruptions ` +
        `(unmodified real drafts already failing a gate: ${controls.baselineRealViolations})`,
    );
    log(`artifacts: wrote evals/golden-set.json (${runIds.length} runs), evals/metrics.json, evals/negative-controls.json`);
  }
  log("M1 pipeline finished");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
