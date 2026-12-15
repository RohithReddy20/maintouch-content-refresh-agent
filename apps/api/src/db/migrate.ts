import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, getPool } from "./client.js";
import { inspectMigrations, migrationsFolder, recoveryAdvice } from "./migration-history.js";

export async function runMigrations(pool = getPool()): Promise<void> {
  const client = await pool.connect();
  try {
    // Serialize startup and CLI migrations on the same connection, including
    // Drizzle's journal check outside its transaction.
    await client.query("select pg_advisory_lock(hashtextextended('maintouch:application:migrations', 0))");
    const history = await inspectMigrations(client);
    if (history.issue) throw new Error(`${history.issue} ${recoveryAdvice(history)}`);
    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;");
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    // End this one startup session even after a failed transaction. Its lock
    // must never follow a pooled connection to an unrelated request.
    client.release(true);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations()
    .then(() => console.log("[db] migrations applied"))
    .catch((err) => {
      console.error("[db] migration failed", err);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
