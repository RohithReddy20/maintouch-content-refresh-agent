/**
 * M2 gate check — fast and READ-ONLY (SELECTs + a directory listing; never writes):
 *   pnpm --filter @maintouch/api run m2:verify
 * Schema (19 tables, migration 0002 applied), the seeded maintouch.com demo workspace still pristine (207 pages,
 * 607 facts, 48 ok probes, 6252 GSC rows, 5 awaiting_approval runs with 19 pending hunks, 0 publications, brand
 * profile v1 active), and no test leftovers (pgboss_test_* schemas, fixture / smoke / e2e-clone workspaces, orphaned
 * content mirrors). Prints a PASS/FAIL table and exits non-zero on any FAIL.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MIRROR_ROOT } from "../cms/github.js";
import { closeDb, getPool } from "../db/client.js";

const SEEDED_SITE_URL = "https://maintouch.com";
const EXPECTED_TABLES = [
  "aeo_probe_runs",
  "aeo_prompts",
  "brand_facts",
  "brand_profiles",
  "claim_verifications",
  "cms_publications",
  "eval_cases",
  "eval_runs",
  "eval_suite_runs",
  "gsc_metrics",
  "llm_cost_ledger",
  "page_versions",
  "pages",
  "proposed_rules",
  "refresh_hunks",
  "refresh_runs",
  "run_steps",
  "webhook_deliveries",
  "workspaces",
] as const;
const JOURNAL = fileURLToPath(new URL("../../drizzle/meta/_journal.json", import.meta.url));

interface Row {
  status: "PASS" | "FAIL" | "INFO";
  check: string;
  value: string;
  rule: string;
}

const rows: Row[] = [];
function check(name: string, value: number | string, ok: boolean, rule: string): void {
  rows.push({ status: ok ? "PASS" : "FAIL", check: name, value: String(value), rule });
}
function info(name: string, value: number | string, rule = "informational"): void {
  rows.push({ status: "INFO", check: name, value: String(value), rule });
}

async function main(): Promise<void> {
  const pool = getPool();
  const one = async (sql: string, params: unknown[] = []): Promise<number> => {
    const { rows: r } = await pool.query<Record<string, unknown>>(sql, params);
    return Number(Object.values(r[0] ?? { n: 0 })[0] ?? 0);
  };

  /* ---------------- schema ---------------- */
  const { rows: tables } = await pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const present = new Set(tables.map((t) => t.table_name));
  const missing = EXPECTED_TABLES.filter((t) => !present.has(t));
  check("tables present", `${EXPECTED_TABLES.length - missing.length}/${EXPECTED_TABLES.length}`, missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : "all 19");

  const journal = JSON.parse(await readFile(JOURNAL, "utf8")) as { entries: { idx: number; tag: string; when: number }[] };
  const m2 = journal.entries.find((e) => e.tag.startsWith("0002_"));
  const { rows: applied } = await pool.query<{ created_at: string }>(`select created_at::text from drizzle.__drizzle_migrations order by created_at`);
  const appliedWhens = new Set(applied.map((a) => Number(a.created_at)));
  check(
    "migrations applied",
    `${applied.length} (${journal.entries.length} in journal)`,
    applied.length === journal.entries.length && !!m2 && appliedWhens.has(m2.when),
    `= journal, incl. ${m2?.tag ?? "0002_* (missing from journal!)"}`,
  );

  /* ---------------- seeded workspace ---------------- */
  const { rows: wsRows } = await pool.query<{ id: string }>(`select id from workspaces where site_url = $1`, [SEEDED_SITE_URL]);
  check("seeded workspace (maintouch.com)", wsRows.length, wsRows.length === 1, "= 1");
  const ws = wsRows[0]?.id;
  if (ws) {
    const p = [ws];
    const pageCount = await one(`select count(*) from pages where workspace_id = $1`, p);
    check("pages", pageCount, pageCount === 207, "= 207");
    const facts = await one(
      `select count(*) from brand_facts f
        where f.brand_profile_id = (select coalesce(bp.facts_profile_id, bp.id) from brand_profiles bp where bp.workspace_id = $1 and bp.active order by bp.version desc limit 1)`,
      p,
    );
    check("brand facts (active profile)", facts, facts === 607, "= 607");
    const probes = await one(
      `select count(*) from aeo_probe_runs where workspace_id = $1 and status = 'ok'
          and batch_id = (select batch_id from aeo_probe_runs where workspace_id = $1 order by created_at desc limit 1)`,
      p,
    );
    check("AEO probes ok (latest batch)", probes, probes === 48, "= 48 (8 prompts × 2 engines × 3)");
    const gsc = await one(`select count(*) from gsc_metrics where workspace_id = $1`, p);
    check("GSC metric rows", gsc, gsc === 6252, "= 6252");
    const awaiting = await one(`select count(*) from refresh_runs where workspace_id = $1 and state = 'awaiting_approval'`, p);
    check("runs awaiting_approval", awaiting, awaiting === 5, "= 5");
    const hunks = await one(
      `select count(*) from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1 and r.state = 'awaiting_approval'`,
      p,
    );
    check("hunks of awaiting runs", hunks, hunks === 19, "= 19");
    const reviewed = await one(
      `select count(*) from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.workspace_id = $1 and h.review_status <> 'pending'`,
      p,
    );
    check("hunks not pending (any run)", reviewed, reviewed === 0, "= 0 (all pending)");
    const pubs = await one(`select count(*) from cms_publications c join refresh_runs r on r.id = c.refresh_run_id where r.workspace_id = $1`, p);
    check("cms publications", pubs, pubs === 0, "= 0");
    const { rows: profiles } = await pool.query<{ version: number; active: boolean }>(
      `select version, active from brand_profiles where workspace_id = $1 order by version`,
      p,
    );
    const activeVersions = profiles.filter((v) => v.active).map((v) => v.version);
    check(
      "brand profile versions",
      profiles.map((v) => `v${v.version}${v.active ? "*" : ""}`).join(",") || "none",
      profiles.length === 1 && activeVersions.length === 1 && activeVersions[0] === 1,
      "only v1, active",
    );
    info("proposed rules", await one(`select count(*) from proposed_rules where workspace_id = $1`, p));
    info("eval suite runs", await one(`select count(*) from eval_suite_runs where workspace_id = $1`, p));
    info("webhook deliveries", await one(`select count(*) from webhook_deliveries where workspace_id = $1`, p));
    const { rows: states } = await pool.query<{ state: string; n: number }>(
      `select state::text, count(*)::int as n from refresh_runs where workspace_id = $1 group by 1 order by 1`,
      p,
    );
    info("runs by state", states.map((s) => `${s.state}=${s.n}`).join(", ") || "none");
  }

  /* ---------------- test leftovers ---------------- */
  const { rows: schemas } = await pool.query<{ nspname: string }>(`select nspname from pg_namespace where nspname like 'pgboss\\_test\\_%'`);
  check("leftover pgboss_test_* schemas", schemas.length, schemas.length === 0, schemas.length ? schemas.map((s) => s.nspname).join(", ") : "= 0");
  const { rows: stray } = await pool.query<{ id: string; site_url: string }>(
    `select id, site_url from workspaces where site_url <> $1 and (site_url like 'https://test-%.invalid' or site_url like '%m2-smoke=%' or site_url like '%e2e-clone=%')`,
    [SEEDED_SITE_URL],
  );
  check("leftover test / smoke / e2e clones", stray.length, stray.length === 0, stray.length ? stray.map((s) => s.site_url).join(", ") : "= 0");
  const { rows: allWs } = await pool.query<{ id: string }>(`select id from workspaces`);
  info("workspaces total", allWs.length);
  const orphanDeliveries = await one(`select count(*) from webhook_deliveries where workspace_id is null`);
  info("webhook deliveries without a workspace", orphanDeliveries, "informational (unattributable inbound requests)");

  let mirrors: string[] = [];
  try {
    mirrors = (await readdir(DEFAULT_MIRROR_ROOT, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    mirrors = [];
  }
  const known = new Set(allWs.map((w) => w.id));
  const orphanMirrors = mirrors.filter((m) => !known.has(m));
  check(
    "orphaned content mirrors",
    orphanMirrors.length,
    orphanMirrors.length === 0,
    orphanMirrors.length ? orphanMirrors.map((m) => path.join(DEFAULT_MIRROR_ROOT, m)).join(", ") : `= 0 (${mirrors.length} mirror dir(s))`,
  );
  const bossSchema = process.env.PGBOSS_SCHEMA ?? "pgboss";
  const bossPresent = await one(`select count(*) from pg_namespace where nspname = $1`, [bossSchema]);
  info(`pg-boss schema "${bossSchema}"`, bossPresent ? "present" : "absent", "created on first API/worker start");

  /* ---------------- report ---------------- */
  console.log("M2 database verification (read-only)\n");
  const w = Math.max(...rows.map((r) => r.check.length));
  for (const r of rows) console.log(`${r.status.padEnd(4)}  ${r.check.padEnd(w)}  ${r.value.padStart(12)}   (${r.rule})`);
  const failed = rows.filter((r) => r.status === "FAIL").length;
  if (failed) {
    console.error(`\n${failed} check(s) FAILED`);
    process.exitCode = 1;
  } else {
    console.log("\nAll M2 database checks passed.");
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
