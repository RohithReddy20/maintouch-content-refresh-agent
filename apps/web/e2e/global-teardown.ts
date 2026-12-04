/** Delete the clone (+ git mirror), then fail if any row of the seeded workspace changed during the run. */
import { existsSync } from "node:fs";
import path from "node:path";
import { closeDb } from "../../api/src/db/client.js";
import { deleteClone, diffSnapshots, listClones, mirrorOrigin, snapshot } from "../../api/src/scripts/lib/workspace-clone.js";
import { cloneState, hasCloneState, SEEDED_WORKSPACE_ID, SNAPSHOT_ENV } from "./env";

export default async function globalTeardown(): Promise<void> {
  const problems: string[] = [];
  try {
    if (hasCloneState()) {
      const { workspaceId } = cloneState();
      await deleteClone(workspaceId, SEEDED_WORKSPACE_ID);
      const left = (await listClones()).clones.some((c) => c.id === workspaceId);
      if (left) problems.push(`clone ${workspaceId} still present after delete`);
      if (existsSync(path.dirname(mirrorOrigin(workspaceId)))) problems.push(`content mirror of ${workspaceId} still present`);
      if (!problems.length) console.log(`[e2e] clone ${workspaceId} and its content mirror deleted`);
    }
    const before = process.env[SNAPSHOT_ENV];
    if (before) {
      const diff = diffSnapshots(JSON.parse(before) as Record<string, string>, await snapshot(SEEDED_WORKSPACE_ID));
      if (diff.length) problems.push(`the seeded workspace CHANGED during the E2E run:\n  ${diff.join("\n  ")}`);
      else console.log("[e2e] seeded workspace unchanged (every row of every table hashed before/after)");
    }
  } finally {
    await closeDb();
  }
  if (problems.length) throw new Error(problems.join("\n"));
}
