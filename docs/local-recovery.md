# Local backup and recovery

A working copy includes the PostgreSQL records, the key that decrypts saved connections and each website’s Git history. Keep a record of the app revision and migration level alongside the backup. This guide covers a single local installation.

## Before upgrading

Run the backup steps below with the API and workers stopped. Migrations `0011` through `0014` add review receipts, per-edit versions, archive state and the last failed fetch. Use `pnpm db:migrate` on the restored copy and check an open draft there before upgrading the original. Restart the API and workers on the same revision.

Use `pnpm setup:check` to inspect the target before starting the API. It checks the recorded timestamps and SQL hashes in order, core tables and required extensions. It makes no schema changes. A passing check does not validate every column or the contents of a backup.

| Result | What to do |
| --- | --- |
| No application objects or history | Confirm the database address. A new installation can run `pnpm db:migrate`. |
| Earlier matching migrations | Back up and test the remaining migrations on a restored copy. |
| Newer migrations | Use the matching application version or a compatible backup. |
| Changed SQL, a gap, missing core tables or application objects without history | Check the database address, checkout and backup. Recover the matching history before restarting. Avoid editing the journal by hand. |

The API checks the same history before migrating. Concurrent starts take turns on one PostgreSQL advisory lock per database. A conflicting history stops startup before the app creates extensions or runs migrations.

An archived website is still present in the backup, including saved credentials. Sign-off reasons are stored in the database. Protect the dump accordingly. After a restore, compare archive status, paused schedules, active sign-offs and any failed scans as well as the page counts.

## Try the rehearsal first

Run `pnpm e2e:recovery` from the project root with a plain local `DATABASE_URL`. It requires PostgreSQL client tools (`pg_dump`, `pg_restore`, `psql`), Git, Chromium and a role able to create databases and the required extensions. The test creates a sample site and performs an approval, local merge and rollback. It uses mock responses and three disposable databases.

After the worker stops, the test backs up the sample database, copies the fixture key and bare Git repository and restores to a new database and directory. A fresh process runs migrations and compares the workspace snapshots. It checks decryption of a test value, Git object integrity and the commit on `main`.

In a separate database, the test installs the first three migrations and inserts a fictional website. It starts three upgrades concurrently, checks that the website survived and verifies that conflicting histories stop the migrator. The databases and temporary directory are removed on exit. This rehearsal leaves no usable backup of your installation.

## Before changing an existing installation

1. Pause scheduled work. Finish or reconcile active publishes, webhooks and rollbacks. Stop the API and workers so database and mirror files stay in sync. Record any jobs that still need attention.
2. Identify the database selected by `DATABASE_URL`. Identify the data directory selected by `CONTENT_REFRESH_DATA_DIR`, then legacy `MAINTOUCH_DATA_DIR`, then the repository’s `.data`. Check for custom mirror locations.
3. Make a private, dated backup outside the repository. Include the `public` and `drizzle` schemas, including their data. Record role grants separately if the installation uses custom ownership or grants. Retain each `content-mirror/<workspace-id>/origin.git` directory. The checkout is disposable and the app rebuilds it. Keep any local review exports you need separately.
4. Preserve the matching `secrets/encryption.key` and `secrets/oauth-state.key` or the original externally managed values for `CONTENT_REFRESH_ENCRYPTION_KEY` (legacy `MAINTOUCH_ENCRYPTION_KEY`) and `GSC_OAUTH_STATE_SECRET`. Preserve any separate provider, webhook and deployment configuration through the existing credential store. Never put keys in a report, a command argument or source control.

The database commands below use the PostgreSQL client’s connection settings. Point them at the intended local server and set `PGDATABASE` to the current application database. `BACKUP_DIR` must name a new private directory on protected storage. Use a separate protected location for keys.

```sh
umask 077
mkdir -m 700 "${BACKUP_DIR:?set BACKUP_DIR to a new backup directory}" &&
pg_dump -Fc --schema=public --schema=drizzle -f "$BACKUP_DIR/site.dump" "${PGDATABASE:?set PGDATABASE}" &&
pg_restore --list "$BACKUP_DIR/site.dump" > "$BACKUP_DIR/archive.list"
```

This backup omits the pg-boss queue. An in-flight operation can already have reached a destination. Check the receiver or repository before retrying it. The test does not exercise crash recovery during an external write.

## Restore to a separate installation

Use an empty database on the intended server. Set `RESTORE_DB` to a new database name. These commands expect the standard `public` schema created with a new database. The restore list skips just that schema creation. It retains the app tables, indexes, data and migration history.

```sh
createdb "${RESTORE_DB:?choose a new database name}" &&
psql -X -v ON_ERROR_STOP=1 -d "$RESTORE_DB" -c \
  'CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;' &&
sed '/ SCHEMA - public /d' "$BACKUP_DIR/archive.list" > "$BACKUP_DIR/restore.list" &&
pg_restore --no-owner --no-privileges --single-transaction \
  --use-list "$BACKUP_DIR/restore.list" -d "$RESTORE_DB" "$BACKUP_DIR/site.dump"
```

Restore the original key material and mirrors under a separate data directory before starting the app. Point `DATABASE_URL` and `CONTENT_REFRESH_DATA_DIR` at the restored copy. Verify those values independently of `PGDATABASE`. Run `pnpm db:migrate` there and keep workers off while inspecting the result.

Compare website, page, fact, review, publication and version counts with the source. Compare the latest merge and rollback commits against each restored mirror using `git --git-dir <origin.git> fsck --full` and `git --git-dir <origin.git> rev-parse refs/heads/main`. Verify a previously encrypted value through the app without logging the secret. If decryption fails, recover the original key before reconnecting or saving settings.

Retain the original installation until the restored copy has passed these checks. Reconcile queued work, deployment destinations and schedules before starting a single worker. No backup command here publishes a page or verifies a live deployment.
