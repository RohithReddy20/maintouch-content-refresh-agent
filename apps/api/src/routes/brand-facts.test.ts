import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRunDetail } from "../api/queries/runs.js";
import { closeDb, getDb } from "../db/client.js";
import { brandProfiles, claimVerifications, pages, refreshRuns } from "../db/schema.js";
import { quoteMatch } from "../feedback/facts.js";
import { reviewHunk } from "../feedback/review.js";
import { publishPreconditions } from "../publish/service.js";
import { loadRefreshContext, loadStepContext } from "../refresh/context.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let fx: SeededApiFixture;
beforeEach(async () => { fx = await seedApiFixture(db); });
afterEach(async () => { await cleanupApiFixture(db, fx); });
afterAll(closeDb);
const route = () => "/api/workspaces/" + fx.workspaceId + "/brand/facts";
const list = async (query = "") => json<{ profileId: string; items: {
  id: string; sourceHash: string; quoteMatch: string; retired: boolean;
}[] }>(await app.request(route() + query));
const save = (profileId: string, sourceHash: string, retired = true) => app.request(route(), {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ profileId, sourceHash, factId: fx.factId, retired, reason: "Owner checked the source." }),
});

describe("versioned fact decisions", () => {
  it("blocks an already approved edit at delivery while preserving historical evidence", async () => {
    const { runId, profileId } = fx;
    const hunkId = fx.hunkIds[0]!;
    await reviewHunk(db, { runId, hunkId, action: "approve" });
    expect((await publishPreconditions(db, runId)).ok).toBe(true);
    const source = (await list()).items[0]!;
    expect(source).toMatchObject({ retired: false, quoteMatch: "literal" });
    const concurrent = await Promise.all([save(profileId, source.sourceHash), save(profileId, source.sourceHash)]);
    expect(concurrent.map(r => r.status).sort()).toEqual([200, 409]);
    const archived = await list("?state=retired");
    expect(archived.items[0]).toMatchObject({ id: fx.factId, retired: true });
    expect((await list("?state=active")).items).toHaveLength(0);
    expect((await loadRefreshContext(db, runId)).facts.map(f => f.id)).toContain(fx.factId);
    const step = await loadStepContext(db, runId);
    expect(step.profile.id).toBe(profileId);
    expect(step.facts).toHaveLength(0);
    const detail = await getRunDetail(db, runId);
    expect(detail.hunks[0]?.claims.find(c => c.factId === fx.factId)).toMatchObject({ status: "needs_review" });
    expect(detail.hunks[0]?.approvalEligibility).toMatchObject({ eligible: false, retiredFact: true });
    expect(detail.hunks[1]?.approvalEligibility.retiredFact).toBeUndefined();
    await expect(reviewHunk(db, { runId, hunkId, action: "approve" })).rejects.toThrow("retired fact");
    const blocked = await publishPreconditions(db, runId);
    expect(blocked.ok).toBe(false);
    expect(blocked.problems.join(" ")).toContain("retired fact");
    await db.update(refreshRuns).set({ brandProfileId: archived.profileId }).where(eq(refreshRuns.id, runId));
    expect((await loadRefreshContext(db, runId)).facts).toHaveLength(0);
    await db.update(refreshRuns).set({ brandProfileId: profileId }).where(eq(refreshRuns.id, runId));
    await json(await save(archived.profileId, source.sourceHash, false));
    expect((await publishPreconditions(db, runId)).ok).toBe(true);
    const versions = await db.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, fx.workspaceId));
    expect(versions.find(v => v.id === archived.profileId)?.changeNote).toContain("Owner checked the source.");
    expect(versions.find(v => v.id === profileId)?.retiredFactIds).toEqual([]);
  });

  it("refuses stale decisions and restores only when the quote is still supported", async () => {
    const source = (await list()).items[0]!;
    await json(await save(fx.profileId, "old-hash"), 409);
    await db.update(refreshRuns).set({ state: "publishing" }).where(eq(refreshRuns.id, fx.runId));
    await json(await save(fx.profileId, source.sourceHash), 409);
    await db.update(refreshRuns).set({ state: "awaiting_approval" }).where(eq(refreshRuns.id, fx.runId));
    await json(await save(fx.profileId, source.sourceHash));
    await db.update(pages).set({ markdown: "A different offer.", contentHash: "changed" }).where(eq(pages.id, fx.platformPageId));
    const latest = await list();
    expect(latest.items[0]?.quoteMatch).toBe("missing");
    await json(await save(latest.profileId, "changed", false), 409);
  });

  it("checks draft evidence signals even without a verifier fact ID", async () => {
    await db.update(claimVerifications).set({ factId: null }).where(eq(claimVerifications.refreshRunId, fx.runId));
    const source = (await list()).items[0]!;
    await json(await save(fx.profileId, source.sourceHash));
    expect((await getRunDetail(db, fx.runId)).hunks[0]?.approvalEligibility.retiredFact).toBe(true);
    const res = await app.request("/api/runs/" + fx.runId + "/bulk-approve", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hunkIds: [fx.hunkIds[0]] }),
    });
    expect(await json(res)).toMatchObject({ approved: [], refused: [expect.objectContaining({ hunkId: fx.hunkIds[0] })] });
  });
});

it("distinguishes formatting from missing evidence without matching partial numbers", () => {
  expect(quoteMatch("+475%\n\nSearch Traffic", "+475% Search Traffic")).toBe("spacing");
  expect(quoteMatch("Plan **includes** 15 days", "Plan includes 15 days")).toBe("normalized");
  expect(quoteMatch("Plan includes 15 days", "5 days")).toBe("missing");
});
