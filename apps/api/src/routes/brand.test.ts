/** Brand Context & Rules reads. */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { brandFacts, brandProfiles } from "../db/schema.js";
import { fixtureProfile } from "../refresh/test-fixtures.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
const MISSING = "00000000-0000-4000-8000-000000000000";
let fx: SeededApiFixture;
let v2Id: string;

beforeAll(async () => {
  fx = await seedApiFixture(db);
  await db.insert(brandFacts).values({
    workspaceId: fx.workspaceId,
    brandProfileId: fx.profileId,
    sourcePageId: fx.platformPageId,
    category: "product_capability",
    statement: "Acme tracks rankings weekly and flags decaying pages.",
    sourceUrl: fx.site.urls.platform,
    evidenceSnippet: "Acme tracks rankings weekly and flags decaying pages.",
    confidence: 0.9,
    verifiedVerbatim: true,
  });
  // v2 = a rule-accept version: inherits v1's facts (factsProfileId), locks a section and bans a phrase.
  const profile = fixtureProfile(fx.site);
  profile.bannedClaims = [...profile.bannedClaims, "/free (tier|plan) forever/i"];
  profile.lockedSections = [{ path: "/blogs/content-decay", anchor: "signs-of-decay", reason: "legal review" }];
  profile.lockedPages = ["/blogs/seo-fundamentals"];
  await db.update(brandProfiles).set({ active: false }).where(eq(brandProfiles.id, fx.profileId));
  const [v2] = await db
    .insert(brandProfiles)
    .values({
      workspaceId: fx.workspaceId,
      version: 2,
      active: true,
      profile,
      sourcePageUrls: [],
      extractionModel: "fixture",
      factsProfileId: fx.profileId,
      changeNote: `accepted proposed rule ${fx.acceptedRuleId}`,
    })
    .returning({ id: brandProfiles.id });
  v2Id = v2!.id;
});

afterAll(async () => {
  await cleanupApiFixture(db, fx);
  await closeDb();
});

describe("brand", () => {
  it("GET /brand returns the active profile with fact stats resolved through factsProfileId", async () => {
    const body = await json<{
      profile: { id: string; version: number; factsProfileId: string; changeNote: string; profile: { brandName: string } };
      facts: { total: number; byCategory: Record<string, number> };
      rules: { pending: number; accepted: number };
      versionCount: number;
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/brand`));
    expect(body.profile).toMatchObject({ id: v2Id, version: 2, factsProfileId: fx.profileId, profile: { brandName: "Acme" } });
    expect(body.facts).toMatchObject({ total: 2, byCategory: { integration: 1, product_capability: 1 } });
    expect(body.rules).toMatchObject({ pending: 1, accepted: 1 });
    expect(body.versionCount).toBe(2);
  });

  it("GET /brand/versions lists versions newest first with counts", async () => {
    const body = await json<{ items: { version: number; active: boolean; counts: { bannedClaims: number; lockedSections: number } }[] }>(
      await app.request(`/api/workspaces/${fx.workspaceId}/brand/versions`),
    );
    expect(body.items.map((v) => [v.version, v.active])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(body.items[0]?.counts).toMatchObject({ bannedClaims: 2, lockedSections: 1 });
  });

  it("GET /brand/facts searches statements, filters by category and paginates", async () => {
    type Facts = { items: { statement: string; sourceUrl: string; evidenceSnippet: string; category: string }[]; total: number; factsProfileId: string };
    const all = await json<Facts>(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts`));
    expect(all.total).toBe(2);
    expect(all.factsProfileId).toBe(fx.profileId);
    const hub = await json<Facts>(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts?q=hubspot`));
    expect(hub.items).toEqual([
      expect.objectContaining({ statement: "Acme integrates with HubSpot and Webflow.", sourceUrl: fx.site.urls.platform, evidenceSnippet: "Acme integrates with HubSpot and Webflow" }),
    ]);
    const cap = await json<Facts>(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts?category=product_capability&limit=1`));
    expect(cap.items.map((f) => f.category)).toEqual(["product_capability"]);
    const wild = await json<Facts>(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts?q=${encodeURIComponent("100%")}`));
    expect(wild.total).toBe(0);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts?category=nope`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/brand/facts?limit=1000`), 400);
  });

  it("GET /brand/locked merges auto-locked paths, profile locks and page flags", async () => {
    const body = await json<{
      autoLockedPaths: string[];
      lockedPages: { path: string; reasons: string[] }[];
      lockedSections: { path: string; anchor: string; source: string; heading: string | null; reason: string | null }[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/brand/locked`));
    expect(body.autoLockedPaths).toContain("/pricing");
    expect(body.lockedPages).toEqual([
      expect.objectContaining({ url: fx.site.urls.seoFundamentals, path: "/blogs/seo-fundamentals", pageType: "blog", reasons: ["brand_profile"] }),
      expect.objectContaining({ path: "/pricing", reasons: ["auto_locked_path", "page_flag:auto-locked path"] }),
    ]);
    expect(body.lockedSections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "/blogs/answer-engine-optimization-guide", anchor: "get-started", source: "page", heading: "Get started" }),
        expect.objectContaining({ path: "/blogs/content-decay", anchor: "signs-of-decay", source: "brand_profile", reason: "legal review", heading: "Signs of decay" }),
      ]),
    );
  });

  it("GET /brand/banned-claims classifies patterns and links accepted rules", async () => {
    const body = await json<{ version: number; items: { pattern: string; kind: string; valid: boolean; fromRule: { id: string } | null }[] }>(
      await app.request(`/api/workspaces/${fx.workspaceId}/brand/banned-claims`),
    );
    expect(body.version).toBe(2);
    expect(body.items).toEqual([
      { pattern: "guaranteed #1 ranking", kind: "phrase", valid: true, fromRule: { id: fx.acceptedRuleId, decidedAt: expect.any(String) } },
      { pattern: "/free (tier|plan) forever/i", kind: "regex", valid: true, fromRule: null },
    ]);
  });

  it("GET /rules lists proposed rules with their source hunk, filterable by status", async () => {
    type Rules = { items: { id: string; status: string; ruleText: string; source: { pageUrl: string | null; anchor: string | null } }[]; total: number };
    const all = await json<Rules>(await app.request(`/api/workspaces/${fx.workspaceId}/rules`));
    expect(all.total).toBe(2);
    const pending = await json<Rules>(await app.request(`/api/workspaces/${fx.workspaceId}/rules?status=pending`));
    expect(pending.items).toEqual([
      expect.objectContaining({ id: fx.pendingRuleId, status: "pending", source: expect.objectContaining({ pageUrl: fx.site.urls.target, anchor: "__intro" }) }),
    ]);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/rules?status=maybe`), 400);
  });

  it("404s for unknown workspaces", async () => {
    for (const p of ["brand", "brand/versions", "brand/facts", "brand/locked", "brand/banned-claims", "rules"]) {
      await json(await app.request(`/api/workspaces/${MISSING}/${p}`), 404);
    }
  });
});
