import { and, eq, notInArray, sql } from "drizzle-orm";
import { TERMINAL_RUN_STATES } from "@maintouch/shared";
import { ApiError, notFound } from "../api/errors.js";
import { emitEvent } from "../events/bus.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { QUEUES } from "../worker/queues.js";
import { refreshRuns, workspaces } from "./schema.js";

export function archivedWebsite() {
  return new ApiError(409, "website_archived", "This website is archived. Restore it before making changes.");
}

/** The row lock is only useful inside the caller's transaction. Also guards workers and non-HTTP callers. */
export async function requireActive(db: DbExecutor, id: string) {
  const [site] = await db.select({ archivedAt: workspaces.archivedAt, version: workspaces.activityVersion })
    .from(workspaces).where(eq(workspaces.id, id)).for("share");
  if (!site) throw notFound("workspace", id);
  if (site.archivedAt) throw archivedWebsite();
  return site.version;
}

const lockKey = (workspaceId: string) => sql`hashtextextended(${"mt-activity:" + workspaceId.toLowerCase()}, 0)`;

/** Keep an archive from cutting across a request that already passed its active-site check.
 * Shared requests do not block each other. No workspace row stays locked during network I/O. */
export async function withActiveSite(db: DbExecutor, workspaceId: string, action: () => Promise<void>) {
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(${lockKey(workspaceId)})`);
    const [site] = await tx.select({ archived: workspaces.archivedAt }).from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (site?.archived) throw archivedWebsite();
    await action();
  });
}

function busy() {
  return new ApiError(409, "website_busy", "This website has work in progress. Wait for it to finish before archiving.");
}

async function pendingWork(tx: DbExecutor, id: string, schema: string) {
  const [run] = await tx.select({ id: refreshRuns.id }).from(refreshRuns)
    .where(and(eq(refreshRuns.workspaceId, id), notInArray(refreshRuns.state, [...TERMINAL_RUN_STATES, "awaiting_approval"]))).limit(1);
  if (run) return true;
  const queue = await tx.execute(sql`select to_regclass(format('%I.job', ${schema}::text)) as name`);
  if (!queue.rows[0]?.name) return false;
  // Cron ticks that have not started are invalidated by the activity and connection versions.
  const jobs = await tx.execute(sql`
    select 1 from ${sql.identifier(schema)}.job j
    where j.data->>'workspaceId' = ${id}
      and ((j.name in (${QUEUES.crawl}, ${QUEUES.aeoProbe}) and j.state in ('active','created','retry'))
        or (j.name in (${QUEUES.weekly}, ${QUEUES.gscSync}) and j.state = 'active'))
    limit 1`);
  return jobs.rows.length > 0;
}

export async function changeActivity(
  db: DbExecutor, id: string, input: { archived: boolean; version: number }, schema: string,
) {
  await db.transaction(async tx => {
    const lock = await tx.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(${lockKey(id)}) AS ok`);
    if (!lock.rows[0]?.ok) throw busy();
    const [site] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).for("update");
    if (!site) throw notFound("workspace", id);
    if (site.activityVersion !== input.version || !!site.archivedAt === input.archived) {
      throw new ApiError(409, "activity_changed", "Website status changed in another tab. Check it again.");
    }
    if (input.archived && await pendingWork(tx, site.id, schema)) throw busy();
    const version = site.activityVersion + 1;
    const now = new Date();
    await tx.update(workspaces).set({
      archivedAt: input.archived ? now : null, activityVersion: version,
      scheduleEnabled: false, gscAutoSync: false, gscConnectionVersion: site.gscConnectionVersion + 1,
      updatedAt: now,
    }).where(eq(workspaces.id, site.id));
    await emitEvent(tx, { type: "website.activity", workspaceId: site.id, archived: input.archived, version });
  });
}
