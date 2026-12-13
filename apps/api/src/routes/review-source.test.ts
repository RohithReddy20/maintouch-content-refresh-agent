import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { evalCases, pages, proposedRules, refreshRuns, workspaces } from "../db/schema.js";
import { getRunDetail } from "../api/queries/runs.js";
import { bulkApprove, reviewHunk } from "../feedback/review.js";
import { publishPreconditions } from "../publish/service.js";
import { cleanupApiFixture, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let fx: SeededApiFixture;
beforeEach(async () => {
  fx = await seedApiFixture(db);
  await db.update(workspaces).set({ githubTarget: { mode: "local" } }).where(eq(workspaces.id, fx.workspaceId));
});
afterEach(async () => { await cleanupApiFixture(db, fx); });
afterAll(closeDb);

describe("source readiness before approval", () => {
  it("does not claim a repository comparison for a local mirror", async () => {
    const res = await app.request(`/api/runs/${fx.runId}/source-check`);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("local mirror");
  });

  it("closes only confirmed stale drafts and creates no editor feedback", async () => {
    const { runId, targetPageId, workspaceId } = fx;
    const before = await getRunDetail(db, runId);
    const feedback = async () => Promise.all([
      db.select().from(proposedRules).where(eq(proposedRules.workspaceId, workspaceId)),
      db.select().from(evalCases).where(eq(evalCases.workspaceId, workspaceId)),
    ]);
    const existing = await feedback();
    const close = (expectedPageHash: string, confirmed = true) => app.request(`/api/runs/${runId}/close-stale`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedPageHash, confirmed }),
    });
    expect((await close(before.page.contentHash)).status).toBe(409);
    await db.update(pages).set({ contentHash: "new" }).where(eq(pages.id, targetPageId));
    expect((await close("new", false)).status).toBe(400);
    expect((await close(before.page.contentHash)).status).toBe(409);
    expect((await close("new")).status).toBe(200);
    expect((await close("new")).status).toBe(409);
    const after = await getRunDetail(db, runId);
    expect(after.run).toMatchObject({ state: "rejected", autoApprovable: false, reviewNote: expect.stringContaining("saved page changed") });
    expect(after.hunks.map(h => h.effectiveText)).toEqual(before.hunks.map(h => h.effectiveText));
    expect(await feedback()).toEqual(existing);
  });

  it.each(["stale", "missing"])("blocks both approval paths against a %s base, even if edits still apply", async reason => {
    const { runId, targetPageId } = fx;
    const hunkId = fx.hunkIds[0]!;
    if (reason === "stale") await db.update(pages).set({ contentHash: "different" }).where(eq(pages.id, targetPageId));
    else await db.update(refreshRuns).set({ baseContentHash: null }).where(eq(refreshRuns.id, runId));
    const result = await getRunDetail(db, runId);
    expect(result.approval.bulkApprovableHunkIds).toEqual([]);
    expect(result.hunks[0]?.approvalEligibility.eligible).toBe(false);
    await expect(reviewHunk(db, { runId, hunkId, action: "approve" })).rejects.toMatchObject({ status: 409 });
    await expect(reviewHunk(db, { runId, hunkId, action: "edit", editedText: "A revised page." })).rejects.toMatchObject({ status: 409 });
    expect(await bulkApprove(db, runId, { hunkIds: [hunkId] })).toMatchObject({ approved: [], refused: [{ hunkId }] });
    const check = await app.request(`/api/runs/${runId}/source-check`);
    expect(check.status).toBe(409);
    expect(await check.text()).toContain("saved page");
    expect((await publishPreconditions(db, runId)).ok).toBe(false);
  });
});
