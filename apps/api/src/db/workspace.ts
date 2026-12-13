import { inArray, sql } from "drizzle-orm";
import type { DbExecutor } from "../refresh/state-machine.js";
import type { Db } from "./client.js";
import { workspaces } from "./schema.js";

export interface EnsureWorkspaceInput {
  siteUrl: string;
  name: string;
  sitemapUrl: string;
}

/** Create the workspace for `siteUrl`, or update its name/sitemap if it already exists (upsert by site_url). */
export async function ensureWorkspace(db: Db, input: EnsureWorkspaceInput): Promise<{ id: string }> {
  const [row] = await db
    .insert(workspaces)
    .values({ siteUrl: input.siteUrl, name: input.name, sitemapUrl: input.sitemapUrl })
    .onConflictDoUpdate({
      target: workspaces.siteUrl,
      set: { name: input.name, sitemapUrl: input.sitemapUrl, updatedAt: sql`now()` },
    })
    .returning({ id: workspaces.id });
  if (!row) throw new Error(`ensureWorkspace: upsert returned no row for ${input.siteUrl}`);
  return { id: row.id };
}

/** A create request never renames an existing workspace or replaces its sitemap. */
export async function createWorkspace(db: DbExecutor, input: EnsureWorkspaceInput): Promise<{ id: string; created: boolean }> {
  // Some older scripts persisted an origin with its trailing slash.
  const existing = () => db.select({ id: workspaces.id }).from(workspaces)
    .where(inArray(workspaces.siteUrl, [input.siteUrl, input.siteUrl + "/"])).limit(1);
  const [previous] = await existing();
  if (previous) return { id: previous.id, created: false };
  const [inserted] = await db.insert(workspaces).values({ ...input, githubTarget: { mode: "local" } })
    .onConflictDoNothing({ target: workspaces.siteUrl }).returning({ id: workspaces.id });
  if (inserted) return { id: inserted.id, created: true };
  const [concurrent] = await existing();
  if (!concurrent) throw new Error("Workspace disappeared during creation");
  return { id: concurrent.id, created: false };
}
