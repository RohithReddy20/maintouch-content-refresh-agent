import { sql } from "drizzle-orm";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { QueueName } from "./queues.js";

export type WorkspaceJob<T> = { id: string; state: string; data: T; error: string | null };

/** Read pg-boss history by workspace, including from API processes without a live queue connection. */
export async function latestWorkspaceJob<T>(
  db: DbExecutor, schema: string, queue: QueueName, workspaceId: string,
  options: { data?: object; checkQueueExists?: boolean } = {},
): Promise<WorkspaceJob<T> | null> {
  if (options.checkQueueExists) {
    const table = await db.execute(sql`select to_regclass(format('%I.job', ${schema}::text)) as name`);
    if (!table.rows[0]?.name) return null;
  }
  const result = await db.execute<WorkspaceJob<T>>(sql`
    select id, state::text, data, left(output->>'message', 500) as error from ${sql.identifier(schema)}.job
    where name = ${queue} and singleton_key = ${workspaceId}
      ${options.data ? sql`and data @> ${JSON.stringify(options.data)}::jsonb` : sql``}
    order by (state in ('created', 'retry', 'active')) desc, created_on desc, id desc limit 1`);
  return result.rows[0] ?? null;
}
