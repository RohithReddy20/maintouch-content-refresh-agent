import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRunDetail } from "../api/queries/runs.js";
import { closeDb, getDb } from "../db/client.js";
import { claimVerifications, cmsPublications, evalSuiteRuns, pages, proposedRules, refreshHunks, refreshRuns, reviewExceptions } from "../db/schema.js";
import { compareRunDetails, createClone, deleteClone } from "../scripts/lib/workspace-clone.js";
import { changeFact } from "../feedback/facts.js";
import { bulkApprove, reviewHunk } from "../feedback/review.js";
import { previewRun, publishPreconditions, publishRun } from "../publish/service.js";
import { cleanupApiFixture, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let site: SeededApiFixture;
const decision = "I verified the policy in the vendor agreement.";
const current = async () => (await getRunDetail(db, site.runId)).hunks[0]!;
const receipts = () => db.select().from(reviewExceptions).where(eq(reviewExceptions.refreshRunId, site.runId));
const approve = async (confirmation?: unknown) => app.request(`/api/runs/${site.runId}/hunks/${site.hunkIds[0]}/review`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve", confirmation, reviewVersion: (await current()).reviewVersion }),
});
const confirm = async () => ({ fingerprint: (await current()).exception!.fingerprint, reason: decision });
const source = async () => (await db.select().from(pages).where(eq(pages.id, site.platformPageId)))[0]!;
beforeEach(async () => {
  site = await seedApiFixture(db);
  await db.update(claimVerifications).set({ status: "needs_review", reasoning: "Check plan coverage." })
    .where(eq(claimVerifications.factId, site.factId));
});
afterEach(async () => { await cleanupApiFixture(db, site); });
afterAll(closeDb);

describe("approval of unresolved evidence", () => {
  it("requires a matching decision and keeps duplicate clicks idempotent", async () => {
    const check = await confirm();
    const first = await current();
    expect(first.exception).toMatchObject({ required: true, receipt: null });
    expect(first.exception!.concerns).toHaveLength(1);
    expect((await bulkApprove(db, site.runId)).approved).not.toContain(first.id);
    expect((await approve()).status).toBe(409);
    expect((await approve({ ...check, reason: " " })).status).toBe(400);
    expect((await approve({ ...check, reason: "a".repeat(501) })).status).toBe(400);
    expect((await approve({ ...check, fingerprint: "a".repeat(64) })).status).toBe(409);
    expect(await receipts()).toHaveLength(0);
    const results = await Promise.all([approve(check), approve(check)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    const signed = await current();
    expect(signed.reviewStatus).toBe("approved");
    expect(signed.approvalEligibility.eligible).toBe(false);
    expect(signed.exception).toMatchObject({ required: false, receipt: { current: true, reason: decision } });
    const records = await receipts();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ wording: first.effectiveText, reason: decision, supersededAt: null });
    const preview = await previewRun(db, site.runId, "github_pr");
    expect(preview.ok).toBe(true);
    expect(JSON.stringify(preview)).not.toContain(decision);
    expect(preview.warnings.join(" ")).toContain("sign-off");
  });

  it("does not accept the same confirmation after a source changes, even if the short quote survives", async () => {
    const original = await source();
    const first = await confirm();
    expect((await approve(first)).status).toBe(200);
    const revise = async (note: string) => db.update(pages).set({ markdown: original.markdown + "\n\n" + note })
      .where(eq(pages.id, original.id));
    await revise("This feature is limited to the upper tier.");
    const obsolete = await current();
    expect(obsolete.exception).toMatchObject({ required: true, receipt: { current: false } });
    expect((await approve(first)).status).toBe(409);
    expect((await publishPreconditions(db, site.runId)).ok).toBe(false);
    const second = await confirm();
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect((await approve(second)).status).toBe(200);
    expect((await publishPreconditions(db, site.runId)).ok).toBe(true);
    expect((await receipts()).filter(r => r.supersededAt === null)).toHaveLength(1);
    await db.update(refreshRuns).set({ state: "publishing" }).where(eq(refreshRuns.id, site.runId));
    await revise("A further revision reached the source before the worker started.");
    await expect(publishRun(db, site.runId, { adapterType: "github_pr" })).rejects.toThrow("new sign-off");
  });

  it("keeps a disposable clone’s sign-offs isolated, including stale decisions", async () => {
    // Remove only this fixture’s unrelated rows that the smoke-test copier refuses.
    await db.delete(evalSuiteRuns).where(eq(evalSuiteRuns.workspaceId, site.workspaceId));
    await db.delete(proposedRules).where(eq(proposedRules.workspaceId, site.workspaceId));
    await db.delete(cmsPublications).where(eq(cmsPublications.id, site.publicationId));
    expect((await approve(await confirm())).status).toBe(200);
    for (const stale of [false, true]) {
      if (stale) {
        const page = await source();
        await db.update(pages).set({ markdown: page.markdown + "\n\nOnly on annual plans." }).where(eq(pages.id, page.id));
      }
      const original = await getRunDetail(db, site.runId);
      const clone = await createClone(site.workspaceId);
      try {
        const copy = await getRunDetail(db, clone.runIdMap.get(site.runId)!);
        const exception = copy.hunks[0]!.exception!;
        expect(exception.receipt).toMatchObject({ current: !stale, reason: decision });
        expect(exception.required).toBe(stale);
        const pair = () => compareRunDetails(original, copy, [[clone.siteUrl, site.site.siteUrl]]);
        expect(pair()).toEqual([]);
        exception.fingerprint = original.hunks[0]!.exception!.fingerprint;
        expect(pair().join()).toContain("reused sign-off hash");
        exception.fingerprint = "bad";
        expect(pair().join()).toContain("invalid");
        exception.required = !stale;
        expect(pair().join()).toContain("exception.required");
      } finally {
        await deleteClone(clone.id, site.workspaceId);
      }
    }
  });

  it("requires a fresh sign-off after fact retirement and restoration", async () => {
    expect((await approve(await confirm())).status).toBe(200);
    const base = { factId: site.factId, sourceHash: (await source()).contentHash, reason: "Updated owner guidance" };
    const changed = await changeFact(db, site.workspaceId, { ...base, profileId: site.profileId, retired: true });
    expect((await current()).approvalEligibility.retiredFact).toBe(true);
    expect((await approve(await confirm())).status).toBe(409);
    await changeFact(db, site.workspaceId, { ...base, profileId: changed.id, retired: false });
    expect((await receipts())[0]!.supersededAt).not.toBeNull();
    expect((await publishPreconditions(db, site.runId)).ok).toBe(false);
    expect((await approve(await confirm())).status).toBe(200);
    expect((await publishPreconditions(db, site.runId)).ok).toBe(true);
  });

  it("does not grandfather disputed approvals or allow unchanged text to bypass the check by saving it as an edit", async () => {
    const { runId } = site;
    const hunk = await current();
    await db.update(refreshHunks).set({ reviewStatus: "approved" }).where(eq(refreshHunks.id, hunk.id));
    expect((await publishPreconditions(db, runId)).ok).toBe(false);
    const input = { runId, hunkId: hunk.id, editedText: hunk.effectiveText };
    await reviewHunk(db, { ...input, action: "edit" });
    const saved = await current();
    expect(saved.claims).toEqual([]);
    expect(saved.exception?.required).toBe(true);
    await expect(reviewHunk(db, { ...input, action: "approve" })).rejects.toThrow("unresolved claims");
  });

  it("clears an active receipt when a reviewer rejects the edit and never puts the reason into rule learning", async () => {
    expect((await approve(await confirm())).status).toBe(200);
    const result = await reviewHunk(db, { runId: site.runId, hunkId: site.hunkIds[0]!, action: "reject", reason: "off_brand_voice" });
    expect((await receipts())[0]!.supersededAt).not.toBeNull();
    expect(JSON.stringify(result.rule)).not.toContain(decision);
    expect(JSON.stringify(result.evalCase)).not.toContain(decision);
  });
});

describe("review versions across tabs", () => {
  const write = (action: string, body: object) => app.request(`/api/runs/${site.runId}/hunks/${site.hunkIds[1]}/review`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...body }),
  });
  const edit = (editedText: string, reviewVersion?: number) => write("edit", { editedText, reviewVersion });
  const reason = "off_brand_voice";

  it("allows only one of two edits based on the same version and returns the winning wording", async () => {
    const a = "Many teams still audit their content by hand.";
    const b = "Content teams still review many pages manually.";
    const responses = await Promise.all([edit(a, 0), edit(b, 0)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    const conflict = await responses.find(r => r.status === 409)!.json() as {
      error: { details: { reviewVersion: number; effectiveText: string } };
    };
    const winner = (await getRunDetail(db, site.runId)).hunks[1]!;
    expect(winner.reviewVersion).toBe(1);
    expect(conflict.error.details).toMatchObject({ reviewVersion: 1, effectiveText: winner.effectiveText });
    expect((await edit("An outdated save.")).status).toBe(409);
    expect((await write("reject", { reason, reviewVersion: 0 })).status).toBe(409);
    expect((await edit(winner.effectiveText === a ? b : a, 1)).status).toBe(200);
    expect((await getRunDetail(db, site.runId)).hunks[1]!.reviewVersion).toBe(2);
  });

  it("requires the current versions to reject a whole run and creates no rule on a stale request", async () => {
    const reject = (versions: Record<string, number>) => app.request(`/api/runs/${site.runId}/reject`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason, versions }),
    });
    expect((await edit("Many teams still review pages manually.", 0)).status).toBe(200);
    expect((await reject({})).status).toBe(409);
    const detail = await getRunDetail(db, site.runId);
    expect(detail.run.state).toBe("awaiting_approval");
    expect((await reject(Object.fromEntries(detail.hunks.map(h => [h.id, h.reviewVersion])))).status).toBe(200);
  });
});
