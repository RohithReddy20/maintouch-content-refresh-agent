import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, getDb, getPool } from "./client.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function runMigrations(): Promise<void> {
  await getPool().query("CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;");
  await migrate(getDb(), { migrationsFolder: path.resolve(here, "../../drizzle") });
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
