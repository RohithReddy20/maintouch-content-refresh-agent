/** Read-only local setup checks. Never calls an inference endpoint or prints credentials. */
import pg from "pg";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { DEFAULT_DATABASE_URL } from "../db/client.js";
import { selectProvider } from "../llm/index.js";
import { checkProviderReadiness } from "../llm/readiness.js";

async function main() {
  let failed = false;
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeSupported = (major === 22 && minor >= 12) || major === 24 || major >= 26;
  console.log(`${nodeSupported ? "OK" : "FAIL"} Node ${process.versions.node}${nodeSupported ? "" : " — use Node 22.12+, 24, or 26+ to match the installed toolchain"}`);
  failed ||= !nodeSupported;

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    connectionTimeoutMillis: 3000, statement_timeout: 3000, max: 1 });
  try {
    const extensions = await pool.query<{ extname: string }>("select extname from pg_extension where extname in ('pgcrypto','pg_trgm','vector')");
    const installed = new Set(extensions.rows.map((row) => row.extname));
    const missing = ["pgcrypto", "pg_trgm", "vector"].filter((name) => !installed.has(name));
    const tables = await pool.query<{ workspace: string | null; runs: string | null }>("select to_regclass('public.workspaces') as workspace, to_regclass('public.refresh_runs') as runs");
    const journal = await pool.query<{ journal: string | null }>("select to_regclass('drizzle.__drizzle_migrations') as journal");
    const expected = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
    const applied = journal.rows[0]?.journal
      ? await pool.query<{ hash: string; created_at: string }>("select hash, created_at from drizzle.__drizzle_migrations")
      : { rows: [] };
    const pending = expected.filter((migration) => !applied.rows.some((row) => Number(row.created_at) === migration.folderMillis && row.hash === migration.hash));
    if (missing.length || !tables.rows[0]?.workspace || !tables.rows[0]?.runs || pending.length) {
      console.log(`FAIL Database reachable, setup incomplete${missing.length ? ` (missing extensions: ${missing.join(", ")})` : ""}. Run pnpm db:migrate.`);
      if (pending.length) console.log(`FAIL ${pending.length} application migration(s) are missing or do not match this checkout.`);
      failed = true;
    } else console.log(`OK PostgreSQL reachable; required extensions and all ${expected.length} application migrations match this checkout`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "connection_error";
    console.log(`FAIL PostgreSQL unavailable (${code}). Export DATABASE_URL; start PostgreSQL or run docker compose up -d --wait.`);
    failed = true;
  } finally { await pool.end(); }

  try {
    const { provider } = selectProvider();
    const status = await checkProviderReadiness(provider);
    console.log(`${status.status === "unavailable" ? "FAIL" : status.status === "ready" ? "OK" : "CHECK"} Provider ${provider}: ${status.detail}`);
    if (status.status === "unavailable") {
      failed = true;
      const alternatives = await Promise.all((["claude", "codex", "gemini"] as const)
        .filter((name) => name !== provider && !(provider === "cli" && name === "claude"))
        .map((name) => checkProviderReadiness(name)));
      for (const candidate of alternatives.filter((item) => item.status !== "unavailable")) {
        console.log(`Available option: LLM_PROVIDER=${candidate.provider}. ${candidate.detail}`);
      }
    }
  } catch {
    console.log("FAIL Invalid LLM_PROVIDER. Choose claude, codex, gemini, anthropic, or cli.");
    failed = true;
  }
  console.log("No model requests were made. Subscription quota and model access are not checked.");
  process.exitCode = failed ? 1 : 0;
}

void main().catch(() => { console.error("Setup check failed. Check your environment configuration."); process.exitCode = 1; });
