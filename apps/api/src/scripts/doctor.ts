/** Read-only local setup checks. Never calls an inference endpoint or prints credentials. */
import pg from "pg";
import { inspectMigrations, recoveryAdvice } from "../db/migration-history.js";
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
    const history = await inspectMigrations(pool);
    if (history.issue) {
      console.log(`FAIL ${history.issue} ${recoveryAdvice(history)}`);
      failed = true;
    } else if (missing.length || history.state !== "current") {
      console.log(`FAIL PostgreSQL reachable. ${history.applied} of ${history.expected} application migrations applied.`);
      if (missing.length) console.log(`Missing extensions · ${missing.join(", ")}`);
      if (history.applied) console.log("Back up this installation and test the upgrade on a restored copy first. See docs/local-recovery.md.");
      console.log("Run pnpm db:migrate on the intended database.");
      failed = true;
    } else console.log(`OK PostgreSQL reachable. Required extensions and all ${history.expected} application migrations match this checkout.`);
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
