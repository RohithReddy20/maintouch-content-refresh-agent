/** Optional restore rehearsal. Both databases and the key are disposable browser fixtures. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import { getPool } from "../../db/client.js";
import { DATA_DIR, encryptSecret } from "../../lib/crypto.js";
import { mirrorPaths } from "../../cms/github.js";
import { snapshot } from "./workspace-clone.js";

const exec = promisify(execFile);

export async function rehearseRecovery(admin: pg.Client, source: URL, root: string) {
  assert.match(source.pathname, /^\/journey_[0-9a-f]{32}$/);
  assert.equal(source.href, process.env.DATABASE_URL);
  assert.equal(DATA_DIR, root);
  assert(!source.search, "Use a plain local PostgreSQL URL for the recovery rehearsal.");
  const pool = getPool();
  const sites = await pool.query<{ id: string; site_url: string }>("select id, site_url from workspaces");
  assert.equal(sites.rowCount, 1);
  const site = sites.rows[0]!;
  assert.equal(new URL(site.site_url).hostname, "roastery.example.org");
  await pool.query("update workspaces set webhook_secret_enc = $1 where id = $2", [encryptSecret("fixture recovery probe"), site.id]);
  const original = await snapshot(site.id);
  const archive = join(root, "journey.dump");
  const restored = join(root, "restored");
  const name = "restore_" + randomUUID().replaceAll("-", "");
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, PGHOST: source.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: source.port || "5432", PGUSER: decodeURIComponent(source.username) || process.env.PGUSER || userInfo().username,
    PGPASSWORD: decodeURIComponent(source.password) || process.env.PGPASSWORD,
  };
  await exec("pg_dump", ["-w", "-Fc", "--schema=public", "--schema=drizzle", "-f", archive, source.pathname.slice(1)], { env });
  // PostgreSQL already created public. Keep every other object, including the drizzle schema.
  const contents = join(root, "restore.list");
  const list = await exec("pg_restore", ["--list", archive], { env });
  await writeFile(contents, list.stdout.replace(/^.* SCHEMA - public .*$/gm, ""), { mode: 0o600 });
  await mkdir(restored, { mode: 0o700 });
  await cp(join(root, "secrets"), join(restored, "secrets"), { recursive: true });
  const origin = (dir: string) => mirrorPaths(join(dir, "content-mirror"), site.id).origin;
  await cp(origin(root), origin(restored), { recursive: true });
  await exec("git", ["--git-dir", origin(restored), "fsck", "--full"]);
  const head = async (dir: string) => (await exec("git", ["--git-dir", origin(dir), "rev-parse", "refs/heads/main"])).stdout;
  assert.equal(await head(root), await head(restored));

  await admin.query(`CREATE DATABASE "${name}"`);
  try {
    await exec("psql", ["-Xw", "-v", "ON_ERROR_STOP=1", "-d", name, "-c",
      "create extension if not exists pgcrypto; create extension if not exists pg_trgm; create extension if not exists vector;"], { env });
    await exec("pg_restore", ["-w", "--no-owner", "--no-privileges", "--single-transaction", "--use-list", contents, "-d", name, archive], { env });

    // A fresh process must load the copied key and the restored DB, never cached source handles.
    const destination = new URL(source);
    destination.pathname = "/" + name;
    const check = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import { closeDb, getPool } from "./src/db/client.ts";
      import { runMigrations } from "./src/db/migrate.ts";
      import { decryptSecret } from "./src/lib/crypto.ts";
      import { snapshot } from "./src/scripts/lib/workspace-clone.ts";
      await runMigrations();
      const { rows: [site] } = await getPool().query("select id, webhook_secret_enc from workspaces");
      if (decryptSecret(site.webhook_secret_enc) !== "fixture recovery probe") throw new Error("Decryption failed");
      console.log(JSON.stringify(await snapshot(site.id)));
      await closeDb();
    `], { env: { ...env, NODE_ENV: "test", CONTENT_REFRESH_DATA_DIR: restored, DATABASE_URL: destination.href } });
    assert.deepEqual(JSON.parse(check.stdout), original);
    console.log("[restore] Workspace hashes, encrypted fixture and local Git history verified.");
  } finally {
    await admin.query(`DROP DATABASE "${name}"`);
  }
}
