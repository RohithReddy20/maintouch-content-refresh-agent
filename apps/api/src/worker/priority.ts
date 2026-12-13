/**
 * Priority helpers shared by the weekly scheduler and manual refresh triggers: both rank pages with the real
 * prioritizer (latest AEO batch + GSC + staleness, with lock / cooldown / run-lock exclusions).
 */
import { and, desc, eq, sql } from "drizzle-orm";
import type { PriorityBreakdown } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts } from "../db/schema.js";
import { prioritizeCandidates } from "../prioritize/prioritize.js";

/** Newest AEO batch with successful answers for this workspace's current question set. */
export async function latestAeoBatchId(db: Db, workspaceId: string): Promise<string | null> {
  const [latest] = await db
    .select({ batchId: aeoProbeRuns.batchId })
    .from(aeoProbeRuns)
    .innerJoin(aeoPrompts, eq(aeoPrompts.id, aeoProbeRuns.promptId))
    .where(and(eq(aeoProbeRuns.workspaceId, workspaceId), eq(aeoPrompts.workspaceId, workspaceId), eq(aeoPrompts.active, true), eq(aeoProbeRuns.status, "ok")))
    .groupBy(aeoProbeRuns.batchId)
    .orderBy(desc(sql`min(${aeoProbeRuns.createdAt})`), desc(aeoProbeRuns.batchId))
    .limit(1);
  return latest?.batchId ?? null;
}

export const COOLDOWN_REASON_PREFIX = "cooldown_until:";

export interface PagePriority {
  score: number;
  breakdown: PriorityBreakdown;
  batchId: string | null;
}

/**
 * The prioritizer's breakdown for ONE page (a manual trigger). Uses `limit: 0` so batch-only cannibalization-cluster
 * dedupe never annotates the page the user explicitly chose; lock / cooldown / active-run exclusions are kept and
 * re-checked durably by prioritizeStep. With `overrideCooldown` the cooldown exclusion is dropped (it is the one
 * guard an explicit override may bypass). Returns null when the page is not a ranked
 * editorial candidate — the run then carries a null breakdown and prioritizeStep checks the guards directly.
 */
export async function pagePriority(
  db: Db,
  workspaceId: string,
  pageId: string,
  opts: { now?: Date; overrideCooldown?: boolean } = {},
): Promise<PagePriority | null> {
  const batchId = await latestAeoBatchId(db, workspaceId);
  const { ranked } = await prioritizeCandidates(db, workspaceId, { batchId, limit: 0, now: opts.now });
  const hit = ranked.find((r) => r.pageId === pageId);
  if (!hit) return null;
  if (!opts.overrideCooldown) return { score: hit.score, breakdown: hit.breakdown, batchId };
  const exclusionReasons = hit.breakdown.exclusionReasons.filter((r) => !r.startsWith(COOLDOWN_REASON_PREFIX));
  return {
    score: hit.score,
    breakdown: { ...hit.breakdown, exclusionReasons, excluded: exclusionReasons.length > 0 },
    batchId,
  };
}
