/**
 * 1. Preflight: the web dev server and the API (through its /api proxy) answer, and the API's workflow engine runs.
 * 2. Snapshot every row of the seeded workspace (compared again in global teardown).
 * 3. Create a disposable clone with all 10 seeded runs and prove it renders like the seeded workspace
 *    (GET /api/runs/:id diff for every run). The clone is deleted again if that check fails.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { closeDb } from "../../api/src/db/client.js";
import { createClone, deleteClone, seededWorkspaceId, snapshot, verifyCloneRuns } from "../../api/src/scripts/lib/workspace-clone.js";
import { BASE_URL, OUTPUT_DIR, SEEDED_WORKSPACE_ID, setCloneState, SNAPSHOT_ENV } from "./env";

async function preflight(): Promise<void> {
  const fail = (what: string, err: unknown) => {
    throw new Error(
      `E2E preflight: ${what} (${err instanceof Error ? err.message : String(err)}).\n` +
        `  Start the API (pnpm dev:api, :3001) and the web dev server (pnpm --filter @maintouch/web dev), ` +
        `or point E2E_BASE_URL at a running one (now ${BASE_URL}).`,
    );
  };
  try {
    const res = await fetch(`${BASE_URL}/`, { signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    fail(`web dev server not reachable at ${BASE_URL}`, err);
  }
  try {
    const res = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { db?: { ok?: boolean }; worker?: { started?: boolean; workersRunning?: boolean } };
    if (res.status !== 200 || !body.db?.ok) throw new Error(`HTTP ${res.status}, db ${JSON.stringify(body.db)}`);
    if (!body.worker?.started || !body.worker.workersRunning) {
      throw new Error(`workflow engine/workers not running (${JSON.stringify(body.worker)}); publishing needs them`);
    }
  } catch (err) {
    fail(`API not healthy through ${BASE_URL}/api`, err);
  }
}

export default async function globalSetup(): Promise<void> {
  await preflight();
  const seededId = await seededWorkspaceId();
  if (seededId !== SEEDED_WORKSPACE_ID) throw new Error(`seeded workspace id ${seededId} ≠ the contract's ${SEEDED_WORKSPACE_ID}`);
  process.env[SNAPSHOT_ENV] = JSON.stringify(await snapshot(seededId));

  const t0 = Date.now();
  const clone = await createClone(seededId, { label: "e2e" });
  try {
    const v = await verifyCloneRuns(`${BASE_URL}/api`, seededId, clone.id);
    const bad = v.pairs.filter((p) => !p.identical);
    if (!v.ok) {
      throw new Error(
        `clone ${clone.id} does not render like the seeded workspace:\n` +
          [...v.unpaired, ...bad.map((p) => `${p.path} (${p.state}): ${p.differences.join("; ")}`)].join("\n"),
      );
    }
    const seededRunIds = [...clone.runIdMap.keys()];
    setCloneState({ workspaceId: clone.id, runIds: clone.runIds, awaitingRunIds: clone.awaitingRunIds, seededRunIds });
    await mkdir(OUTPUT_DIR, { recursive: true });
    await writeFile(
      path.join(OUTPUT_DIR, "clone.json"),
      `${JSON.stringify({ workspaceId: clone.id, counts: clone.counts, runIdMap: Object.fromEntries(clone.runIdMap), verification: v.pairs }, null, 2)}\n`,
    );
    console.log(
      `[e2e] clone ${clone.id}: ${clone.runIds.length} runs (${clone.awaitingRunIds.length} awaiting), ` +
        `${v.pairs.length}/${v.pairs.length} run details identical to seeded, ${Date.now() - t0} ms`,
    );
  } catch (err) {
    await deleteClone(clone.id, seededId).catch(() => undefined);
    await closeDb();
    throw err;
  }
  await closeDb();
}
