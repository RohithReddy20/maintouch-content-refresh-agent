import { and, eq, isNull, sql } from "drizzle-orm";
import { archivedWebsite, requireActive } from "../db/activity.js";
import { ApiError, notFound } from "../api/errors.js";
import type { DbExecutor as Db } from "../refresh/state-machine.js";
import type { LlmUsage } from "./types.js";
import { workspaces as w } from "../db/schema.js";

export class DailyCallLimitError extends ApiError {
  readonly retryable = false;
  // A blocked repair can follow a completed, billable first attempt.
  usage?: LlmUsage;
  constructor(minimum = 1) {
    super(429, "daily_call_limit", minimum > 1
      ? `This action needs at least ${minimum} model requests. Check the remaining daily limit in Runs & reliability → Costs.`
      : "This site has reached its daily model request limit. Check the cost ledger or wait until 00:00 UTC. A limit of zero pauses requests until changed.");
  }
}

const today = sql`(statement_timestamp() at time zone 'UTC')::date`;
const used = sql<number>`case when ${w.callDay} = ${today} then ${w.dailyCalls} else 0 end`;
const status = {
  limit: w.dailyCallLimit,
  used: used.as("used_today"),
  day: sql<string>`to_char(${today}, 'YYYY-MM-DD')`.as("utc_day"),
};

export async function getCallLimit(db: Db, workspaceId: string) {
  const [row] = await db.select(status).from(w).where(eq(w.id, workspaceId));
  if (!row) throw notFound("workspace", workspaceId);
  return row;
}

export async function setCallLimit(db: Db, workspaceId: string, limit: number | null, expected: number | null) {
  const [row] = await db.update(w).set({ dailyCallLimit: limit })
    .where(and(eq(w.id, workspaceId), expected === null ? isNull(w.dailyCallLimit) : eq(w.dailyCallLimit, expected)))
    .returning(status);
  if (!row) {
    await getCallLimit(db, workspaceId);
    throw new ApiError(409, "limit_changed", "The limit changed elsewhere. Check the latest limit before saving again.");
  }
  return row;
}

/** Fast feedback before enqueue. Workers must still reserve a slot at the call boundary. */
export async function requireCallCapacity(db: Db, workspaceId: string, minimum = 1) {
  await requireActive(db, workspaceId);
  const { used, limit } = await getCallLimit(db, workspaceId);
  if (limit !== null && used + minimum > limit) throw new DailyCallLimitError(minimum);
}

/** A single conditional UPDATE serializes workers. Count accepted attempts even if the process later fails. */
export async function reserveCall(db: Db, workspaceId: string) {
  const [row] = await db.update(w)
    .set({ callDay: today, dailyCalls: sql`${used} + 1` })
    .where(and(eq(w.id, workspaceId), isNull(w.archivedAt), sql`(${w.dailyCallLimit} is null or ${used} < ${w.dailyCallLimit})`))
    .returning({ id: w.id });
  if (!row) {
    const [site] = await db.select({ archived: w.archivedAt }).from(w).where(eq(w.id, workspaceId));
    if (site?.archived) throw archivedWebsite();
    throw new DailyCallLimitError();
  }
}
