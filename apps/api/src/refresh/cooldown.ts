import { sql } from "drizzle-orm";

/** Correlated with the outer pages row. Reassess after either the page or the governing profile changes. */
export const lastNoChangeAt = sql<Date | null>`(
  select max(assessed.completed_at) from refresh_runs as assessed
  where assessed.page_id = "pages"."id" and assessed.workspace_id = "pages"."workspace_id"
    and assessed.brand_profile_id = (
      select id from brand_profiles
      where workspace_id = "pages"."workspace_id" and active
      order by version desc limit 1
    )
    and assessed.state = 'no_changes' and assessed.base_content_hash = "pages"."content_hash"
)`.mapWith((value: string | Date) => new Date(value));

export function cooldownStartedAt(published: Date | null, assessed: Date | null): Date | null {
  return assessed && (!published || assessed > published) ? assessed : published;
}
