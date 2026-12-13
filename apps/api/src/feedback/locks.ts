import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { lockForPath } from "../crawler/classify.js";
import { brandProfiles, pages, workspaces } from "../db/schema.js";
import { emitEvent } from "../events/bus.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { ReviewError } from "./errors.js";
import { writeProfileVersion } from "./rules.js";

export const LockChange = z.strictObject({
  profileId: z.guid(),
  pageId: z.guid(),
  contentHash: z.string().min(1).max(128),
  anchor: z.string().min(1).max(1024).nullable(),
  locked: z.boolean(),
  reason: z.string().trim().min(1).max(300),
});

/** Only profile locks are editable. A null anchor always means the entire, exact path. */
export function changeLock(db: DbExecutor, workspaceId: string, change: z.infer<typeof LockChange>) {
  return db.transaction(async tx => {
    const [site] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("update");
    if (!site) throw new ReviewError(404, "Website not found.");
    const [profile] = await tx.select().from(brandProfiles).where(and(
      eq(brandProfiles.workspaceId, workspaceId), eq(brandProfiles.active, true), eq(brandProfiles.id, change.profileId),
    ));
    if (!profile) throw new ReviewError(409, "The active profile changed. Reload the page before changing a lock.");
    const [page] = await tx.select({
      path: pages.path, hash: pages.contentHash, sections: pages.sections, locked: pages.locked, automatic: pages.lockedSections,
    }).from(pages).where(and(eq(pages.workspaceId, workspaceId), eq(pages.id, change.pageId))).for("share");
    if (!page) throw new ReviewError(404, "Page not found in this website.");
    if (page.hash !== change.contentHash) throw new ReviewError(409, "The page changed. Check its latest sections first.");
    if (page.locked || lockForPath(page.path).locked) throw new ReviewError(409, "Automatic page protection cannot be changed here.");

    const next = structuredClone(profile.profile);
    const { path } = page;
    const { anchor, locked, reason } = change;
    const pageLocked = next.lockedPages.includes(path);
    if (anchor === null) {
      if (pageLocked === locked) throw new ReviewError(409, "That page already has this setting.");
      if (locked) next.lockedPages.push(path);
      else next.lockedPages = next.lockedPages.filter(p => p !== path);
    } else {
      if (pageLocked || page.automatic.includes(anchor)) throw new ReviewError(409, "Page or automatic protection applies here.");
      if (page.sections.filter(s => s.anchor === anchor).length !== 1) throw new ReviewError(409, "Choose a unique section on the current page.");
      const matches = (s: { path: string; anchor: string }) => s.path === path && s.anchor === anchor;
      if (next.lockedSections.some(matches) === locked) throw new ReviewError(409, "That section already has this setting.");
      if (locked) next.lockedSections.push({ path, anchor, reason });
      else next.lockedSections = next.lockedSections.filter(s => !matches(s));
    }
    const note = `${locked ? "Locked" : "Unlocked"} ${path}${anchor ? "#" + anchor : ""} — ${reason}`;
    const saved = await writeProfileVersion(tx, profile, next, note);
    await emitEvent(tx, { type: "brand.changed", workspaceId, brandProfileId: saved.id });
    return saved;
  });
}
