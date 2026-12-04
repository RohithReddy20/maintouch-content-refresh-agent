import { sql } from "drizzle-orm";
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
