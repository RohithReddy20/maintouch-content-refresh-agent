/**
 * TEST-ONLY helpers for src/cms + src/publish tests: tmp mirror roots, git inspection of a bare origin, an in-process
 * HTTP server in front of the loopback webhook receiver (with fault injection), and direct run/hunk inserts.
 * Never imported by production code.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { revisionHash, type RefreshHunk } from "@maintouch/shared";
import type { Db } from "../db/client.js";
import { pages, refreshHunks, refreshRuns, workspaces } from "../db/schema.js";
import type { WorkspaceRow } from "../refresh/context.js";
import { runGit } from "./git.js";
import { mirrorPaths } from "./github.js";
import { handleWebhookDelivery } from "./webhook-receiver.js";

export async function makeTmpDir(prefix = "maintouch-cms-test-"): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

export async function removeDir(dir: string | undefined): Promise<void> {
  if (dir) await rm(dir, { recursive: true, force: true });
}

/** Run git against the bare origin of a workspace mirror. */
export async function originGit(mirrorRoot: string, workspaceId: string, args: string[]): Promise<string> {
  const { base, origin } = mirrorPaths(mirrorRoot, workspaceId);
  return (await runGit(args, { cwd: base, gitDir: origin })).stdout;
}

export async function loadWorkspace(db: Db, workspaceId: string): Promise<WorkspaceRow> {
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) throw new Error(`workspace ${workspaceId} not found`);
  return ws;
}

export function flattenHeaders(h: IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(h)) out[k] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}

export interface ReceiverServer {
  url: string;
  server: Server;
  requests: { headers: Record<string, string | undefined>; rawBody: string; status: number }[];
  /** Statuses to answer with (instead of the receiver) for the next requests, in order. */
  failNext: (...statuses: number[]) => void;
  close: () => Promise<void>;
}

/** In-process HTTP server mounting POST /api/webhook-receiver → handleWebhookDelivery (raw body). */
export async function startReceiverServer(db: Db): Promise<ReceiverServer> {
  const queue: number[] = [];
  const requests: ReceiverServer["requests"] = [];
  let base = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const headers = flattenHeaders(req.headers);
        const forced = queue.shift();
        if (forced !== undefined) {
          requests.push({ headers, rawBody, status: forced });
          res.writeHead(forced, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `injected ${forced}` }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/webhook-receiver") {
          try {
            const out = await handleWebhookDelivery(db, { headers, rawBody, url: `${base}${req.url}` });
            requests.push({ headers, rawBody, status: out.status });
            res.writeHead(out.status, { "content-type": "application/json" });
            res.end(JSON.stringify(out.body));
          } catch (err) {
            requests.push({ headers, rawBody, status: 500 });
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
          }
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${base}/api/webhook-receiver`,
    server,
    requests,
    failNext: (...statuses) => queue.push(...statuses),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface HunkSpec {
  hunk: RefreshHunk;
  reviewStatus?: "pending" | "approved" | "rejected" | "edited";
  editedText?: string | null;
}

/** Inserts a run (default state awaiting_approval, base = the page's current contentHash) with persisted hunks. */
export async function insertRunWithHunks(
  db: Db,
  input: {
    workspaceId: string;
    pageId: string;
    hunks: HunkSpec[];
    state?: (typeof refreshRuns.$inferInsert)["state"];
    baseContentHash?: string;
  },
): Promise<{ runId: string; hunkIds: string[] }> {
  const [page] = await db.select({ contentHash: pages.contentHash }).from(pages).where(eq(pages.id, input.pageId));
  if (!page) throw new Error(`page ${input.pageId} not found`);
  const [run] = await db
    .insert(refreshRuns)
    .values({
      workspaceId: input.workspaceId,
      pageId: input.pageId,
      state: input.state ?? "awaiting_approval",
      trigger: "manual",
      baseContentHash: input.baseContentHash ?? page.contentHash,
      revisionHash: revisionHash(input.hunks.map((h) => h.hunk)),
      llmProvider: "mock",
      draftModel: "fixture",
    })
    .returning({ id: refreshRuns.id });
  const runId = run!.id;
  const rows = await db
    .insert(refreshHunks)
    .values(
      input.hunks.map((s, ordinal) => ({
        refreshRunId: runId,
        pageId: input.pageId,
        ordinal,
        ...s.hunk,
        invariantsPassed: true,
        invariantViolations: [],
        cannibalization: [],
        reviewStatus: s.reviewStatus ?? "approved",
        editedText: s.editedText ?? null,
      })),
    )
    .returning({ id: refreshHunks.id, ordinal: refreshHunks.ordinal });
  return { runId, hunkIds: rows.sort((a, b) => a.ordinal - b.ordinal).map((r) => r.id) };
}

/** '-' / '+' content lines of a unified diff (file headers excluded). */
export function changedLines(diff: string): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++")) continue;
    if (line.startsWith("-")) removed.push(line.slice(1));
    else if (line.startsWith("+")) added.push(line.slice(1));
  }
  return { removed, added };
}
