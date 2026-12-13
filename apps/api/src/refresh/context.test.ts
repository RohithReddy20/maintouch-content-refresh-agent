import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPageDetail } from "../api/queries/pages.js";
import { aeoSummary } from "../aeo/stability.js";
import { closeDb, getDb } from "../db/client.js";
import { aeoProbeRuns, aeoPrompts, gscMetrics, workspaces } from "../db/schema.js";
import { prioritizeCandidates } from "../prioritize/prioritize.js";
import { loadActiveProfile, loadAeoEvidence, loadRefreshContext } from "./context.js";
import { createRefreshRun } from "./state-machine.js";
import { cleanupFixture, seedFixture, TARGET_TITLE, type SeededFixture } from "./test-fixtures.js";

const db = getDb();
let first: SeededFixture;
let second: SeededFixture;

beforeAll(async () => {
  [first, second] = await Promise.all([seedFixture(db), seedFixture(db)]);
});
afterAll(async () => {
  await Promise.all([cleanupFixture(db, first?.workspaceId), cleanupFixture(db, second?.workspaceId)]);
  await closeDb();
});

describe("workspace and evidence provenance", () => {
  it("keeps the batch and Search Console source that actually ranked a page", async () => {
    const ws = first.workspaceId;
    await db.update(aeoPrompts).set({ text: TARGET_TITLE }).where(eq(aeoPrompts.id, first.aeoPromptId));
    const ranking = await prioritizeCandidates(db, ws, { batchId: first.aeoBatchId, limit: 1 });
    const priority = ranking.ranked.find((r) => r.pageId === first.targetPageId)!.breakdown;
    expect(priority).toMatchObject({ aeoBatchId: first.aeoBatchId, gscSource: "fixture_replay" });
    expect(priority.matchedAeoPrompts).toHaveLength(1);
    const runId = await createRefreshRun(db, { workspaceId: ws, pageId: first.targetPageId, trigger: "manual", priorityBreakdown: priority });
    const [older] = await db.select().from(aeoProbeRuns).where(eq(aeoProbeRuns.batchId, first.aeoBatchId)).limit(1);
    const newBatch = randomUUID();
    await db.insert(aeoProbeRuns).values({
      ...older!, id: randomUUID(), batchId: newBatch, engine: "newer engine", createdAt: new Date(Date.now() + 1000),
    });
    await db.update(workspaces).set({ gscMode: "live_oauth" }).where(eq(workspaces.id, ws));
    // If live is selected while disconnected, the current page detail cannot label recorded fixture data as live.
    expect((await getPageDetail(db, ws, first.targetPageId)).gsc).toBeNull();
    const [metric] = await db.select().from(gscMetrics).where(eq(gscMetrics.pageId, first.targetPageId)).limit(1);
    const batchId = randomUUID();
    await db.update(workspaces).set({ gscBatchId: batchId, gscLastSyncAt: new Date() }).where(eq(workspaces.id, ws));
    await db.insert(gscMetrics).values({ ...metric!, id: randomUUID(), batchId, source: "live_oauth", query: "live query", clicks: 3 });
    const current = await getPageDetail(db, ws, first.targetPageId);
    expect(current.gsc).toMatchObject({ source: "live_oauth", topQueries: [{ query: "live query" }] });

    const context = await loadRefreshContext(db, runId);
    expect(context.gsc?.source).toBe("fixture_replay");
    expect(context.gsc?.topQueries.some((q) => q.query === "live query")).toBe(false);
    expect(context.aeoEvidence).toHaveLength(1);
    expect(context.aeoEvidence[0]!.batchId).toBe(first.aeoBatchId);
    expect(context.aeoEvidence[0]!.perEngine.flatMap((e) => e.engines)).not.toContain("newer engine");

    // Legacy runs predate the pin. An explicit null means the user ranked before any visibility check.
    expect((await loadAeoEvidence(db, ws, first.priority))[0]?.batchId).toBe(newBatch);
    expect(await loadAeoEvidence(db, ws, { ...first.priority, aeoBatchId: null })).toEqual([]);
  });

  it("refuses a foreign profile and never reads another workspace's prompt or answers", async () => {
    await expect(createRefreshRun(db, {
      workspaceId: second.workspaceId, pageId: second.targetPageId, brandProfileId: first.profileId, trigger: "manual",
    })).rejects.toThrow("unavailable in this workspace");
    await expect(loadActiveProfile(db, second.workspaceId, first.profileId)).rejects.toThrow("unavailable in this workspace");
    expect(await loadAeoEvidence(db, second.workspaceId, first.priority)).toEqual([]);
    const report = await aeoSummary(db, first.aeoBatchId, second.workspaceId);
    expect(report.prompts).toEqual([]);
    expect(report.overall.runs).toBe(0);
  });
});
