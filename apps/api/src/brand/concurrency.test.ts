import { asc, eq } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { brandProfiles } from "../db/schema.js";
import { MockProvider } from "../llm/mock.js";
import { cleanupFixture, seedFixture } from "../refresh/test-fixtures.js";
import { extractBrandContext } from "./extract.js";

const db = getDb();
afterAll(closeDb);

it("serializes concurrent profile publication into distinct versions with exactly one active profile", async () => {
  const fx = await seedFixture(db);
  try {
    const [initial] = await db.select().from(brandProfiles).where(eq(brandProfiles.id, fx.profileId));
    const llm = new MockProvider({ responses: { PageFacts: { facts: [] }, BrandProfile: initial!.profile } });
    const result = await Promise.all([
      extractBrandContext(db, llm, fx.workspaceId, { maxPages: 1 }),
      extractBrandContext(db, llm, fx.workspaceId, { maxPages: 1 }),
    ]);
    expect(new Set(result.map((item) => item.profileId)).size).toBe(2);
    const versions = await db.select().from(brandProfiles).where(eq(brandProfiles.workspaceId, fx.workspaceId)).orderBy(asc(brandProfiles.version));
    expect(versions.map((profile) => profile.version)).toEqual([1, 2, 3]);
    expect(versions.filter((profile) => profile.active).map((profile) => profile.version)).toEqual([3]);
  } finally {
    await cleanupFixture(db, fx.workspaceId);
  }
});
