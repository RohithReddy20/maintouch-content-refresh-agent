/**
 * Disposable clone workspaces of the seeded maintouch.com workspace, with its real refresh runs (for UI work and E2E):
 *
 *   pnpm -s --filter @maintouch/api run e2e:workspace -- create        → {"workspaceId","runIds","awaitingRunIds"}
 *   pnpm -s --filter @maintouch/api run e2e:workspace -- delete <id>…  → removes clone rows + .data/content-mirror/<id>
 *   pnpm -s --filter @maintouch/api run e2e:workspace -- list          → clones, their run states, orphan mirrors
 *   pnpm -s --filter @maintouch/api run e2e:workspace -- verify <id>   → diffs GET /api/runs/:id seeded vs clone (needs the API)
 *   pnpm -s --filter @maintouch/api run e2e:workspace -- snapshot      → per-table row hashes of the seeded workspace
 *
 * JSON goes to stdout, progress to stderr. The seeded workspace is only read; `delete` refuses it (and any non-clone).
 * Env: DATABASE_URL, API_BASE_URL (verify; default http://127.0.0.1:3001).
 */
import { closeDb } from "../db/client.js";
import { createClone, deleteClone, listClones, seededWorkspaceId, snapshot, verifyCloneRuns } from "./lib/workspace-clone.js";

const USAGE = "usage: e2e:workspace -- create | delete <id> [<id>…] | list | verify <id> | snapshot";
const API_BASE = `${(process.env.API_BASE_URL ?? "http://127.0.0.1:3001").replace(/\/+$/, "")}/api`;

const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
const info = (msg: string) => process.stderr.write(`[e2e:workspace] ${msg}\n`);

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2).filter((a) => a !== "--");
  const seededId = await seededWorkspaceId();
  switch (cmd) {
    case "create": {
      const t0 = Date.now();
      const c = await createClone(seededId, { label: "e2e" });
      info(`created ${c.id} in ${Date.now() - t0} ms: ${JSON.stringify(c.counts)}`);
      out({ workspaceId: c.id, runIds: c.runIds, awaitingRunIds: c.awaitingRunIds });
      return;
    }
    case "delete": {
      if (args.length === 0) throw new Error(USAGE);
      for (const id of args) {
        const r = await deleteClone(id, seededId);
        info(`${id}: ${r.deletedRows ? "rows deleted" : "no workspace row"}, ${r.mirrorRemoved ? "mirror removed" : "no mirror"}`);
      }
      out({ deleted: args });
      return;
    }
    case "list":
      out(await listClones());
      return;
    case "verify": {
      const [id] = args;
      if (!id) throw new Error(USAGE);
      const v = await verifyCloneRuns(API_BASE, seededId, id);
      for (const p of v.pairs) {
        info(
          `${p.identical ? "SAME" : "DIFF"} ${p.state.padEnd(17)} ${p.path} — ${p.hunks} hunks, ${p.claims} claims, ` +
            `${p.eligible} eligible / ${p.blocked} blocked, ${p.bulkApprovable} bulk-approvable` +
            (p.identical ? "" : `\n    ${p.differences.join("\n    ")}`),
        );
      }
      for (const u of v.unpaired) info(`UNPAIRED ${u}`);
      out(v);
      if (!v.ok) process.exitCode = 1;
      return;
    }
    case "snapshot":
      out({ workspaceId: seededId, snapshot: await snapshot(seededId) });
      return;
    default:
      throw new Error(USAGE);
  }
}

main()
  .catch((err: unknown) => {
    info(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
