import { fileURLToPath } from "node:url";
import { getTableName, is } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { isPgEnum, PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import * as schema from "./schema.js";

export const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
const tables = Object.values(schema).flatMap(item => is(item, PgTable) ? [getTableName(item)] : []);
const enums = Object.values(schema).flatMap(item => isPgEnum(item) ? [item.enumName] : []);
const core = ["workspaces", "pages", "refresh_runs"];

type Entry = { hash: string; created_at: string | null };
type Local = { hash: string; folderMillis: number };
export type MigrationHistory = {
  state: "fresh" | "pending" | "current" | "newer" | "diverged" | "untracked";
  applied: number;
  expected: number;
  issue: string | null;
};

/** Drizzle uses the newest timestamp to decide what to run. Only an exact prefix can be advanced safely. */
export function compareHistory(local: Local[], rows: Entry[], found: string[]): MigrationHistory {
  const result = (state: MigrationHistory["state"], issue: string | null = null): MigrationHistory =>
    ({ state, applied: rows.length, expected: local.length, issue });
  if (!local.length || local.some((entry, i) => i > 0 && entry.folderMillis <= local[i - 1]!.folderMillis)) {
    return result("diverged", "The local migration timestamps are missing or out of order.");
  }
  if (!rows.length) {
    return found.length
      ? result("untracked", "Application objects exist without recorded migrations.")
      : result("fresh");
  }
  for (const [index, row] of rows.entries()) {
    const expected = local[index];
    if (!expected) {
      if (Number(row.created_at) > local.at(-1)!.folderMillis) {
        return result("newer", "The database has migrations newer than this checkout.");
      }
      return result("diverged", "The database contains unexpected migration entries.");
    }
    if (Number(row.created_at) !== expected.folderMillis) {
      return result("diverged", `Migration ${index + 1} is missing or has an unexpected timestamp.`);
    }
    if (row.hash !== expected.hash) {
      return result("diverged", `Migration ${index + 1} has different SQL in this checkout.`);
    }
  }
  const missing = core.filter(name => !found.includes(name));
  if (missing.length) return result("diverged", `The migration history refers to missing core tables (${missing.join(", ")}).`);
  return result(rows.length === local.length ? "current" : "pending");
}

/** Reads only catalog and migration metadata, never site content or credentials. */
export async function inspectMigrations(db: pg.Pool | pg.PoolClient): Promise<MigrationHistory> {
  const expected = readMigrationFiles({ migrationsFolder });
  const journal = await db.query<{ tracked: boolean }>("select to_regclass('drizzle.__drizzle_migrations') is not null as tracked");
  const applied = journal.rows[0]?.tracked
    ? (await db.query<Entry>("select hash, created_at from drizzle.__drizzle_migrations order by created_at, id")).rows
    : [];
  const objects = await db.query<{ name: string }>(`
    select relname as name from pg_class
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname = any($1::text[])
    union all
    select typname from pg_type
      where typnamespace = 'public'::regnamespace and typtype = 'e' and typname = any($2::text[])
  `, [tables, enums]);
  return compareHistory(expected, applied, objects.rows.map(row => row.name));
}

export function recoveryAdvice(history: MigrationHistory): string {
  return history.state === "newer"
    ? "Use the application revision that created this database or restore a compatible backup."
    : "Check the database and checkout. Restore a matching backup and migration history before retrying.";
}
