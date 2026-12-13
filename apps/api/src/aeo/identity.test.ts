import { eq } from "drizzle-orm";
import { afterAll, it, expect } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { brandProfiles, workspaces } from "../db/schema.js";
import { cleanupFixture, seedFixture } from "../refresh/test-fixtures.js";
import { loadBrandContext } from "./prompts.js";
import { observeAnswer } from "./observe.js";

const db = getDb();
afterAll(closeDb);

it("uses the website brand and source host without counting a workspace display label as a mention", async () => {
  const fx = await seedFixture(db);
  try {
    await db.update(workspaces).set({ name: "Marketing / Demo" }).where(eq(workspaces.id, fx.workspaceId));
    const [row] = await db.select().from(brandProfiles).where(eq(brandProfiles.id, fx.profileId));
    await db.update(brandProfiles).set({ profile: { ...row!.profile, brandName: "Acme Coffee", domain: "wrong-domain.example" } })
      .where(eq(brandProfiles.id, fx.profileId));
    const { identity } = await loadBrandContext(db, fx.workspaceId);
    expect(identity.name).toBe("Acme Coffee");
    expect(identity.domain).toBe(new URL(fx.site.siteUrl).hostname);
    expect(observeAnswer("Marketing / Demo tools can help.", identity).brandMentioned).toBe(false);
    expect(observeAnswer("Try Acme Coffee for fresh beans.", identity).brandMentioned).toBe(true);
  } finally {
    await cleanupFixture(db, fx.workspaceId);
  }
});
