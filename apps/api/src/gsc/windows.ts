import { and, eq, max, sql } from "drizzle-orm";
import type { GscSource } from "@maintouch/shared";
import { gscMetrics, workspaces } from "../db/schema.js";
import type { DbExecutor } from "../refresh/state-machine.js";

export const SEARCH_MAX_AGE_DAYS = 7;

/** Historical rows outside the last successful response must not fill its gaps. */
export function currentSearchRows(workspaceId: string) {
  return sql`(${gscMetrics.source} = 'fixture_replay' or ${gscMetrics.batchId} =
    (select ${workspaces.gscBatchId} from ${workspaces} where ${workspaces.id} = ${workspaceId}))`;
}

export function searchIsCurrent(site: { gscLastSyncAt: Date | null; gscBatchId: string | null }, now = new Date()) {
  return !!site.gscBatchId && !!site.gscLastSyncAt &&
    now.getTime() - site.gscLastSyncAt.getTime() <= SEARCH_MAX_AGE_DAYS * DAY_MS;
}

export const GSC_DATA_LAG_DAYS = 3;
const DAY_MS = 86_400_000;

export function mondayOf(d: Date): Date {
  const utc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dow = (new Date(utc).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(utc - dow * DAY_MS);
}

/** `weeks` Monday dates (oldest first) ending at the last complete week before `endDate`. */
export function weekStarts(endDate: Date, weeks: number): string[] {
  const lastComplete = mondayOf(new Date(endDate.getTime() - 7 * DAY_MS));
  const out: string[] = [];
  for (let i = weeks - 1; i >= 0; i--) out.push(new Date(lastComplete.getTime() - i * 7 * DAY_MS).toISOString().slice(0, 10));
  return out;
}

/** One cutoff per property, even when a page disappears from the latest import. */
export async function lastSearchWeek(db: DbExecutor, workspaceId: string, source: GscSource) {
  if (source === "live_oauth") {
    const [ws] = await db.select({ synced: workspaces.gscLastSyncAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!ws?.synced) return undefined;
    return weekStarts(new Date(ws.synced.getTime() - GSC_DATA_LAG_DAYS * DAY_MS), 1)[0];
  }
  const [row] = await db.select({ week: max(gscMetrics.date) }).from(gscMetrics)
    .where(and(eq(gscMetrics.workspaceId, workspaceId), eq(gscMetrics.source, source)));
  return row?.week ?? undefined;
}

/** Never bridge gaps or count absent weeks as measured zeros. */
export function searchWindows(weeks: string[], end: string | undefined, recentWeeks: number, priorWeeks: number) {
  const cutoff = end ?? weeks.at(-1);
  const observed = new Set(weeks);
  const grid = cutoff ? weekStarts(new Date(Date.parse(cutoff) + 7 * DAY_MS), recentWeeks + priorWeeks) : [];
  const recent = grid.slice(-recentWeeks);
  const prior = grid.slice(0, -recentWeeks).filter((day) => day >= (weeks[0] ?? ""));
  const recentComplete = recent.length === recentWeeks && recent.every((day) => observed.has(day));
  const comparable = recentComplete && prior.length >= Math.min(recentWeeks, priorWeeks)
    && prior.length > 0 && prior.every((day) => observed.has(day));
  return { recent, prior, recentComplete, comparable };
}
