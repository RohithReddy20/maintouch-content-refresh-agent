import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { runMigrations } from "../../db/migrate.js";
import { inspectMigrations, migrationsFolder, type MigrationHistory } from "../../db/migration-history.js";

/** Model an older install and deliberately damaged journals only in a new, disposable database. */
export async function rehearseUpgrade(admin: pg.Client, source: URL, root: string) {
  const name = "upgrade_" + randomUUID().replaceAll("-", "");
  const url = new URL(source);
  url.pathname = "/" + name;
  url.searchParams.delete("database");
  const pool = new pg.Pool({ connectionString: url.href, max: 4 });
  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    assert.equal((await pool.query("select current_database() as db")).rows[0].db, name);
    const check = async (state: MigrationHistory["state"]) => {
      const report = await inspectMigrations(pool);
      assert.equal(report.state, state, JSON.stringify(report));
      if (report.issue) {
        await assert.rejects(runMigrations(pool), (error: Error) => error.message.startsWith(report.issue!));
        assert.deepEqual(await inspectMigrations(pool), report);
      }
      return report;
    };
    await check("fresh");
    await pool.query("create table workspaces(id integer)");
    await check("untracked");
    assert.equal((await pool.query("select to_regclass('drizzle.__drizzle_migrations') as journal")).rows[0].journal, null);
    await pool.query("drop table workspaces");

    // Install the actual first three migrations and a site that must survive the upgrade.
    const partial = join(root, "first-three");
    await mkdir(join(partial, "meta"), { recursive: true });
    const journal = JSON.parse(await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8"));
    journal.entries = journal.entries.slice(0, 3);
    await writeFile(join(partial, "meta/_journal.json"), JSON.stringify(journal));
    for (const { tag } of journal.entries) {
      await copyFile(join(migrationsFolder, tag + ".sql"), join(partial, tag + ".sql"));
    }
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;");
    await migrate(drizzle(pool), { migrationsFolder: partial });
    await pool.query("insert into workspaces(name,site_url,sitemap_url) values ('Legacy','https://legacy.invalid','https://legacy.invalid/map.xml')");
    assert.equal((await check("pending")).applied, 3);
    await Promise.all([runMigrations(pool), runMigrations(pool), runMigrations(pool)]);
    const upgraded = await check("current");
    assert.equal((await pool.query("select name from workspaces where archived_at is null")).rows[0].name, "Legacy");

    const log = "drizzle.__drizzle_migrations";
    await pool.query(`insert into ${log}(hash, created_at) select 'next', max(created_at) + 1 from ${log}`);
    await check("newer");
    await pool.query(`delete from ${log} where hash = 'next'`);
    await pool.query(`update ${log} set hash = 'altered' where id = 2`);
    await check("diverged");
    await pool.query(`delete from ${log} where id = 2`);
    await check("diverged");
    console.log(`[upgrade] Three concurrent starts upgraded 3 to ${upgraded.applied} migrations. The site survived. Unsafe histories refused.`);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE "${name}"`);
  }
}
