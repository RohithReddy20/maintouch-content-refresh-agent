import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { closeDb, getDb } from "../db/client.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { json, testApp } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let fx: SeededFixture;
let root: string;
const post = (change: object) => app.request(root + "/brand/locked", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(change),
});
const page = async (id: string) => json<{
  page: { contentHash: string }; sections: { anchor: string; locked: boolean }[]; locks: { locked: boolean };
}>(await app.request(root + "/pages/" + id));

beforeAll(async () => {
  fx = await seedFixture(db);
  root = "/api/workspaces/" + fx.workspaceId;
});
afterAll(async () => {
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

describe("editor locks", () => {
  it("protects automatic locks and refuses missing pages, stale hashes and unknown anchors", async () => {
    const pricing = await page(fx.pricingPageId);
    const change = { pageId: fx.pricingPageId, profileId: fx.profileId, contentHash: pricing.page.contentHash,
      locked: false, anchor: null, reason: "temporary change" };
    await json(await post(change), 409);
    await json(await post({ ...change, pageId: randomUUID() }), 404);
    const target = { ...change, pageId: fx.targetPageId, locked: true };
    await json(await post({ ...target, contentHash: "outdated" }), 409);
    const contentHash = (await page(target.pageId)).page.contentHash;
    await json(await post({ ...target, contentHash, anchor: "not-a-section" }), 409);
    await json(await post({ ...target, contentHash, reason: "  " }), 400);
  });
  it("serializes concurrent changes, keeps existing facts and section locks when a page is released", async () => {
    const target = await page(fx.targetPageId);
    const anchor = target.sections.find(s => !s.locked && s.anchor)!.anchor;
    const change = { profileId: fx.profileId, contentHash: target.page.contentHash, pageId: fx.targetPageId, anchor, locked: true,
      reason: "Protect an approved statement" };
    const results = await Promise.all([post(change), post(change)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const v2 = await json<{ id: string; version: number }>(results.find(r => r.ok)!);
    const v3 = await json<{ id: string }>(await post({ ...change, profileId: v2.id, anchor: null }));
    expect((await page(change.pageId)).locks.locked).toBe(true);
    const v4 = await json<{ id: string }>(await post({ ...change, profileId: v3.id, anchor: null, locked: false }));
    const partial = await page(change.pageId);
    expect(partial.locks.locked).toBe(false);
    expect(partial.sections.find(s => s.anchor === anchor)?.locked).toBe(true);
    await json(await post({ ...change, profileId: v4.id, locked: false }));
    expect((await page(change.pageId)).sections.find(s => s.anchor === anchor)?.locked).toBe(false);
    expect(await json(await app.request(root + "/brand"))).toMatchObject({
      profile: { version: v2.version + 3, factsProfileId: fx.profileId, changeNote: expect.stringContaining(change.reason) },
    });
  });
});
