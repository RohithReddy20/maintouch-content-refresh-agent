import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { snippetIsVerbatim } from "../brand/extract.js";
import { brandFacts, brandProfiles, claimVerifications, pages, refreshHunks, refreshRuns, reviewExceptions, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import { citesRetiredFact } from "../refresh/retired.js";
import { factsProfileIdOf } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { ReviewError } from "./errors.js";
import { writeProfileVersion } from "./rules.js";

export const FactChange = z.strictObject({
  profileId: z.guid(),
  factId: z.guid(),
  sourceHash: z.string().min(1).max(128),
  retired: z.boolean(),
  reason: z.string().trim().min(1).max(300),
});

export function quoteMatch(markdown: string, quote: string) {
  // Check numeric boundaries (e.g. 5 vs 15) even if the raw substring exists.
  if (!snippetIsVerbatim(markdown, quote)) return "missing" as const;
  if (markdown.includes(quote)) return "literal" as const;
  if (markdown.replace(/\s+/g, " ").includes(quote.replace(/\s+/g, " "))) return "spacing" as const;
  return "normalized" as const;
}

/** Check persisted citations even if the wording was subsequently edited or approved. */
export async function retiredCitations(db: DbExecutor, runId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const citations = await db.select({ hunk: claimVerifications.hunkId }).from(claimVerifications)
    .where(and(eq(claimVerifications.refreshRunId, runId), inArray(claimVerifications.factId, ids)));
  const blocked = new Set(citations.map(c => c.hunk));
  // A draft can cite the fact even if verification returned no claims for that edit.
  const hunks = await db.select({ id: refreshHunks.id, signals: refreshHunks.evidenceSignals })
    .from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId));
  const retired = new Set(ids);
  for (const hunk of hunks) {
    if (citesRetiredFact(hunk.signals, retired)) blocked.add(hunk.id);
  }
  return blocked;
}

export const RETIRED_MESSAGE = "This edit cites a retired fact. Reject the edit or restore its evidence in Brand & rules.";

export function changeFact(db: DbExecutor, workspaceId: string, change: z.infer<typeof FactChange>) {
  return db.transaction(async tx => {
    const [site] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    if (!site) throw new ReviewError(404, "Website not found.");
    const [profile] = await tx.select().from(brandProfiles).where(and(eq(brandProfiles.workspaceId, workspaceId),
      eq(brandProfiles.active, true), eq(brandProfiles.id, change.profileId)));
    if (!profile) throw new ReviewError(409, "The active profile changed. Reload the fact before saving.");
    const [publishing] = await tx.select({ id: refreshRuns.id }).from(refreshRuns)
      .where(and(eq(refreshRuns.workspaceId, workspaceId), eq(refreshRuns.state, "publishing"))).limit(1);
    if (publishing) throw new ReviewError(409, "Delivery is underway. Wait for it to finish before changing a fact.");
    const [fact] = await tx.select({ id: brandFacts.id, quote: brandFacts.evidenceSnippet,
      verified: brandFacts.verifiedVerbatim, hash: pages.contentHash, markdown: pages.markdown, path: pages.path,
      failure: pages.latestFetchFailure, httpStatus: pages.httpStatus })
      .from(brandFacts).innerJoin(pages, eq(pages.id, brandFacts.sourcePageId))
      .where(and(eq(brandFacts.workspaceId, workspaceId), eq(brandFacts.id, change.factId),
        eq(brandFacts.brandProfileId, factsProfileIdOf(profile)), eq(pages.workspaceId, workspaceId))).for("share");
    if (!fact) throw new ReviewError(404, "Fact not found in the active fact store.");
    if (fact.hash !== change.sourceHash) throw new ReviewError(409, "The source changed. Check the latest saved quote first.");
    const retired = new Set(profile.retiredFactIds);
    if (retired.has(fact.id) === change.retired) throw new ReviewError(409, "The fact already has this status.");
    if (change.retired) {
      retired.add(fact.id);
      // Restoring the quote later does not reinstate an exception made against earlier evidence.
      const runs = tx.select({ id: refreshRuns.id }).from(refreshRuns)
        .where(and(eq(refreshRuns.workspaceId, workspaceId), eq(refreshRuns.state, "awaiting_approval")));
      await tx.update(reviewExceptions).set({ supersededAt: new Date() })
        .where(and(inArray(reviewExceptions.refreshRunId, runs), isNull(reviewExceptions.supersededAt),
          sql`${reviewExceptions.factIds} @> ${JSON.stringify([fact.id])}::jsonb`));
    } else {
      if (fact.failure || fact.httpStatus >= 400) throw new ReviewError(409, "The latest source scan failed. Rescan it before restoring.");
      if (!fact.verified || quoteMatch(fact.markdown, fact.quote) === "missing") {
        throw new ReviewError(409, "The quote could not be verified on the saved source. Check the page before restoring.");
      }
      retired.delete(fact.id);
    }
    const note = `${change.retired ? "Retired" : "Restored"} fact ${fact.id} on ${fact.path.slice(0, 200)} — ${change.reason}`;
    const version = await writeProfileVersion(tx, profile, profile.profile, note, [...retired]);
    await emitEvent(tx, { type: "brand.changed", workspaceId, brandProfileId: version.id });
    return version;
  });
}
