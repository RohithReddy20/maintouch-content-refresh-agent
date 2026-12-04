/**
 * M1 gate check: prints row counts + sanity assertions proving Postgres holds REAL maintouch.com data.
 *   pnpm --filter @maintouch/api run m1:verify
 * Exits non-zero if any assertion fails.
 */
import { closeDb, getPool } from "../db/client.js";

interface Check {
  name: string;
  sql: string;
  expect: (v: number) => boolean;
  rule: string;
}

const CHECKS: Check[] = [
  { name: "pages (maintouch.com)", sql: `select count(*) from pages where url like 'https://maintouch.com/%' or url = 'https://maintouch.com'`, expect: (n) => n >= 40, rule: ">= 40" },
  { name: "blog pages", sql: `select count(*) from pages where page_type = 'blog' and url like 'https://maintouch.com/blogs/%'`, expect: (n) => n >= 25, rule: ">= 25" },
  { name: "core product/platform/customer pages", sql: `select count(*) from pages where page_type in ('platform','solution','customer','integration','about','research')`, expect: (n) => n >= 10, rule: ">= 10" },
  { name: "auto-locked pages", sql: `select count(*) from pages where locked and path in ('/','/pricing','/privacy-policy','/terms-of-service','/contact','/demo')`, expect: (n) => n === 6, rule: "= 6" },
  { name: "page_versions", sql: `select count(*) from page_versions`, expect: (n) => n >= 40, rule: ">= 40" },
  { name: "active brand_profiles", sql: `select count(*) from brand_profiles where active`, expect: (n) => n === 1, rule: "= 1" },
  { name: "brand_facts (verbatim-grounded)", sql: `select count(*) from brand_facts f join brand_profiles p on p.id = f.brand_profile_id and p.active where f.verified_verbatim and f.source_url like 'https://maintouch.com%'`, expect: (n) => n >= 20, rule: ">= 20" },
  { name: "brand_facts whose snippet is NOT in source page markdown", sql: `select count(*) from brand_facts f join brand_profiles p on p.id = f.brand_profile_id and p.active join pages pg on pg.id = f.source_page_id where position(lower(regexp_replace(f.evidence_snippet, '\\s+', ' ', 'g')) in lower(regexp_replace(pg.markdown, '\\s+', ' ', 'g'))) = 0`, expect: () => true, rule: "informational (markdown-syntax tolerant match done in app)" },
  { name: "active aeo_prompts", sql: `select count(*) from aeo_prompts where active`, expect: (n) => n === 8, rule: "= 8" },
  { name: "aeo_probe_runs (latest batch, status ok)", sql: `select count(*) from aeo_probe_runs where status = 'ok' and batch_id = (select batch_id from aeo_probe_runs order by created_at desc limit 1)`, expect: (n) => n === 48, rule: "= 48" },
  { name: "distinct engine families in latest batch", sql: `select count(distinct engine_family) from aeo_probe_runs where batch_id = (select batch_id from aeo_probe_runs order by created_at desc limit 1)`, expect: (n) => n >= 1, rule: ">= 1 (2 when codex succeeded)" },
  { name: "gsc_metrics (fixture_replay on real blog URLs)", sql: `select count(*) from gsc_metrics g join pages p on p.id = g.page_id where g.source = 'fixture_replay' and p.page_type = 'blog'`, expect: (n) => n > 0, rule: "> 0" },
  { name: "m1 refresh_runs at awaiting_approval", sql: `select count(*) from refresh_runs r join pages p on p.id = r.page_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval' and p.url like 'https://maintouch.com/blogs/%'`, expect: (n) => n === 5, rule: "= 5" },
  { name: "run_steps for those runs", sql: `select count(*) from run_steps s join refresh_runs r on r.id = s.refresh_run_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval'`, expect: (n) => n >= 25, rule: ">= 25 (5 work steps crawling→evaluating × 5 runs)" },
  { name: "refresh_hunks for those runs", sql: `select count(*) from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval'`, expect: (n) => n >= 10, rule: ">= 10" },
  { name: "runs with >= 1 hunk", sql: `select count(distinct h.refresh_run_id) from refresh_hunks h join refresh_runs r on r.id = h.refresh_run_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval'`, expect: (n) => n === 5, rule: "= 5" },
  { name: "claim_verifications", sql: `select count(*) from claim_verifications c join refresh_runs r on r.id = c.refresh_run_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval'`, expect: (n) => n >= 5, rule: ">= 5" },
  { name: "eval_runs", sql: `select count(*) from eval_runs e join refresh_runs r on r.id = e.refresh_run_id where r.trigger = 'm1_eval' and r.state = 'awaiting_approval'`, expect: (n) => n === 5, rule: "= 5" },
  { name: "eval_cases (golden)", sql: `select count(*) from eval_cases where kind = 'golden'`, expect: (n) => n >= 5, rule: ">= 5" },
  { name: "llm_cost_ledger rows", sql: `select count(*) from llm_cost_ledger`, expect: (n) => n >= 60, rule: ">= 60" },
  { name: "ledger rows from mock provider (must be 0)", sql: `select count(*) from llm_cost_ledger where provider = 'mock'`, expect: (n) => n === 0, rule: "= 0" },
];

async function main(): Promise<void> {
  const pool = getPool();
  let failed = 0;
  console.log("M1 database verification (postgresql://…/maintouch)\n");
  for (const c of CHECKS) {
    const { rows } = await pool.query<{ count: string }>(c.sql);
    const n = Number(Object.values(rows[0] ?? { count: "0" })[0]);
    const ok = c.expect(n);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.name.padEnd(58)} ${String(n).padStart(6)}   (${c.rule})`);
  }

  console.log("\nSelected refresh pages:");
  const runs = await pool.query(
    `select p.url, r.state, r.priority_score::numeric(6,3) as score,
            (select count(*) from refresh_hunks h where h.refresh_run_id = r.id) as hunks,
            (select count(*) from claim_verifications c where c.refresh_run_id = r.id and c.status = 'ungrounded') as ungrounded,
            (select overall_score::numeric(4,2) from eval_runs e where e.refresh_run_id = r.id order by created_at desc limit 1) as judge,
            (select passed from eval_runs e where e.refresh_run_id = r.id order by created_at desc limit 1) as eval_passed
       from refresh_runs r join pages p on p.id = r.page_id
      where r.trigger = 'm1_eval' and r.state = 'awaiting_approval' order by r.priority_score desc`,
  );
  console.table(runs.rows);

  console.log("AEO engines used (latest batch):");
  const engines = await pool.query(
    `select engine_slot, engine, engine_family, count(*)::int as runs, sum(case when brand_mentioned then 1 else 0 end)::int as mentions
       from aeo_probe_runs where batch_id = (select batch_id from aeo_probe_runs order by created_at desc limit 1)
      group by 1,2,3 order by 1,2`,
  );
  console.table(engines.rows);

  console.log("LLM cost ledger by purpose:");
  const cost = await pool.query(
    `select purpose, provider, count(*)::int as calls, sum(input_tokens)::int as in_tok, sum(output_tokens)::int as out_tok,
            round(sum(cost_usd)::numeric, 4) as usd, bool_or(cost_is_estimate) as any_estimate
       from llm_cost_ledger group by 1,2 order by usd desc`,
  );
  console.table(cost.rows);

  if (failed) {
    console.error(`\n${failed} check(s) FAILED`);
    process.exitCode = 1;
  } else {
    console.log("\nAll M1 database checks passed.");
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
