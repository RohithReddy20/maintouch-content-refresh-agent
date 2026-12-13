/**
 * GitHubPrAdapter against (1) a real local git mirror in a tmp dir, seeded from a throwaway workspace in the real
 * local Postgres, and (2) an in-process HTTP server implementing the GitHub REST v3 endpoints the adapter calls.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyHunks, renderSectionsMarkdown, revisionHash, unifiedDiff, type PageSection, type RefreshHunk } from "@maintouch/shared";
import { closeDb, getDb } from "../db/client.js";
import { pages } from "../db/schema.js";
import type { PageRow, WorkspaceRow } from "../refresh/context.js";
import { isRetryable } from "../refresh/state-machine.js";
import { cannedDraft, cleanupFixture, seedFixture, SNIPPETS, type SeededFixture } from "../refresh/test-fixtures.js";
import { contentPathFor, refreshBranchName, renderContentFile, stripFrontMatter } from "./document.js";
import { GitHubPrAdapter, mirrorPaths } from "./github.js";
import { changedLines, loadWorkspace, makeTmpDir, originGit, removeDir } from "./test-helpers.js";
import { CmsConflictError, CmsPermanentError, type PublishRequest, type RollbackRequest } from "./types.js";

const db = getDb();
let fx: SeededFixture;
let ws: WorkspaceRow;
let target: PageRow;
let mirrorRoot: string;

beforeAll(async () => {
  fx = await seedFixture(db);
  ws = await loadWorkspace(db, fx.workspaceId);
  [target] = (await db.select().from(pages).where(eq(pages.id, fx.targetPageId))) as [PageRow];
  mirrorRoot = await makeTmpDir();
});

afterAll(async () => {
  await removeDir(mirrorRoot);
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

function requestFor(page: Pick<PageRow, "id" | "url" | "path" | "title" | "h1" | "sections">, hunks: RefreshHunk[], runId = crypto.randomUUID()): PublishRequest {
  const before = renderSectionsMarkdown(page.h1, page.sections);
  const applied = applyHunks(page.sections, hunks);
  expect(applied.errors).toEqual([]);
  const after = renderSectionsMarkdown(page.h1, applied.sections);
  const rev = revisionHash(hunks);
  return {
    workspaceId: ws.id,
    runId,
    idempotencyKey: `${runId}:${rev}:github_pr`,
    revisionHash: rev,
    page: { pageId: page.id, url: page.url, path: page.path, title: page.title, h1: page.h1 },
    before,
    after,
    diff: unifiedDiff(before, after, contentPathFor(page.path)),
    hunks,
    summary: "Adds a direct AEO answer and tightens one sentence.",
  };
}

const commitCount = async () => Number((await originGit(mirrorRoot, ws.id, ["rev-list", "--count", "refs/heads/main"])).trim());

/* ------------------------------------------------------------------ */
/* Local mirror                                                        */
/* ------------------------------------------------------------------ */

describe("GitHubPrAdapter — local git mirror", () => {
  let adapter: GitHubPrAdapter;
  let req: PublishRequest;
  let mergeSha: string;
  let filePath: string;

  beforeAll(() => {
    adapter = new GitHubPrAdapter(db, ws, { mirrorRoot, mode: "local" });
    req = requestFor(target, cannedDraft(fx.site, fx.factId).hunks);
    filePath = contentPathFor(target.path);
  });

  it("defaults to local mode without GITHUB_TOKEN/GITHUB_REPO and keeps the mirror under the injected root", () => {
    expect(new GitHubPrAdapter(db, ws, { mirrorRoot, token: "", repo: "" }).mode).toBe("local");
    expect(mirrorPaths(mirrorRoot, ws.id).base.startsWith(path.resolve(mirrorRoot))).toBe(true);
    expect(filePath).toBe("content/blogs/answer-engine-optimization-guide.md");
  });

  it("preview is read-only and does not create the mirror", async () => {
    const preview = await adapter.preview(req);
    expect(preview.mode).toBe("local");
    expect(preview.after).toBe(req.after);
    expect(changedLines(preview.diff).added.join("\n")).toContain("Which tools help keep content fresh");
    expect(existsSync(mirrorPaths(mirrorRoot, ws.id).origin)).toBe(false);
  });

  it("seeds main from the crawl, then publishes a real branch + --no-ff merge with a hunk-only git diff", async () => {
    const res = await adapter.publish(req);
    mergeSha = res.externalRef;
    expect(mergeSha).toMatch(/^[0-9a-f]{40}$/);
    const d = res.details as Record<string, unknown>;
    expect(d).toMatchObject({ mergeSha, branch: refreshBranchName(target.path, req.runId), path: filePath, files: [filePath], reused: false, seededMirror: true });

    // History in the bare origin: seed → branch commit → merge (2 parents).
    const log = (await originGit(mirrorRoot, ws.id, ["log", "--topo-order", "--format=%H %P|%s", "refs/heads/main"])).trim().split("\n");
    expect(log).toHaveLength(3);
    const [mergeLine, , seedLine] = log;
    expect(mergeLine!.split("|")[0]!.split(" ")).toEqual([mergeSha, d.baseSha, d.commitSha]);
    expect(seedLine).toContain("Seed content mirror from crawl snapshot");
    expect(Number((await originGit(mirrorRoot, ws.id, ["rev-list", "--merges", "--count", "refs/heads/main"])).trim())).toBe(1);

    // The refresh branch was pushed and carries run id + idempotency key in its message.
    const branchSha = (await originGit(mirrorRoot, ws.id, ["rev-parse", `refs/heads/${d.branch as string}`])).trim();
    expect(branchSha).toBe(d.commitSha);
    const branchMsg = await originGit(mirrorRoot, ws.id, ["show", "-s", "--format=%B", branchSha]);
    expect(branchMsg).toContain(`Maintouch-Run-Id: ${req.runId}`);
    expect(branchMsg).toContain(`Maintouch-Idempotency-Key: ${req.idempotencyKey}`);
    expect(await originGit(mirrorRoot, ws.id, ["show", "-s", "--format=%an <%ae>", mergeSha])).toContain("Content Editor <editor@localhost>");

    // One Markdown file per crawled page (6 fixture pages) + README.
    const files = (await originGit(mirrorRoot, ws.id, ["ls-tree", "-r", "--name-only", "refs/heads/main"])).trim().split("\n");
    expect(files.filter((f) => f.startsWith("content/"))).toHaveLength(6);
    expect(files).toEqual(expect.arrayContaining(["README.md", filePath, "content/pricing.md", "content/platform/overview.md"]));

    // The seeded file is exactly the "before" render (so the diff can only contain hunk changes)…
    const seeded = await originGit(mirrorRoot, ws.id, ["show", `${d.baseSha as string}:${filePath}`]);
    expect(seeded).toBe(renderContentFile(target, req.before));
    expect(stripFrontMatter(seeded)).toBe(req.before);
    // …and main now holds the "after" render.
    expect(await originGit(mirrorRoot, ws.id, ["show", `refs/heads/main:${filePath}`])).toBe(renderContentFile(target, req.after));

    // Real `git diff` text whose changed lines are exactly those of the hunk-only document diff.
    const diff = d.diff as string;
    expect(diff.startsWith(`diff --git a/${filePath} b/${filePath}`)).toBe(true);
    expect(changedLines(diff)).toEqual(changedLines(unifiedDiff(renderContentFile(target, req.before), renderContentFile(target, req.after))));
    const { removed, added } = changedLines(diff);
    expect(removed.join("\n")).toContain(SNIPPETS.monitors);
    expect(added.join("\n")).toContain("Which tools help keep content fresh for AI search?");
    expect([...removed, ...added].join("\n")).not.toContain("Track the share of runs"); // untouched section never changes
    // 2 replaced lines (intro, "monitors") + the AEO answer paragraph inserted after its unchanged original.
    expect([removed.length, added.length]).toEqual([2, 4]);
  });

  it("re-publishing the same idempotency key returns the same merge and adds no commits", async () => {
    const before = await commitCount();
    const again = await adapter.publish(req);
    expect(again.externalRef).toBe(mergeSha);
    expect(again.details).toMatchObject({ reused: true, mergeSha });
    expect(await commitCount()).toBe(before);
  });

  it("refuses to overwrite a live document that no longer matches the drafted snapshot", async () => {
    const other = requestFor(target, [cannedDraft(fx.site, fx.factId).hunks[1]!]); // new run, same stale "before"
    const before = await commitCount();
    await expect(adapter.publish(other)).rejects.toBeInstanceOf(CmsConflictError);
    await expect(adapter.publish(other)).rejects.toSatisfy((e: unknown) => !isRetryable(e));
    expect(await commitCount()).toBe(before);
  });

  it("rollback is a real `git revert -m 1` on main; the file is back to its pre-publish content", async () => {
    const before = await commitCount();
    const rb = await adapter.rollback(rollbackReq(req, mergeSha, filePath));
    expect(rb.rollbackRef).toMatch(/^[0-9a-f]{40}$/);
    expect(rb.details).toMatchObject({ mergeSha, reused: false, restoredMatchesPrePublish: true });
    expect(await commitCount()).toBe(before + 1);
    const head = (await originGit(mirrorRoot, ws.id, ["rev-parse", "refs/heads/main"])).trim();
    expect(head).toBe(rb.rollbackRef);
    const msg = await originGit(mirrorRoot, ws.id, ["show", "-s", "--format=%P|%B", head]);
    expect(msg.split("|")[0]!.trim().split(" ")).toHaveLength(1);
    expect(msg).toContain(`This reverts commit ${mergeSha}`);
    expect(await originGit(mirrorRoot, ws.id, ["show", `refs/heads/main:${filePath}`])).toBe(renderContentFile(target, req.before));
  });

  it("rolling back twice returns the existing revert commit", async () => {
    const before = await commitCount();
    const again = await adapter.rollback(rollbackReq(req, mergeSha, filePath));
    const head = (await originGit(mirrorRoot, ws.id, ["rev-parse", "refs/heads/main"])).trim();
    expect(again.rollbackRef).toBe(head);
    expect(again.details).toMatchObject({ reused: true });
    expect(await commitCount()).toBe(before);
  });

  it("adds the snapshot of a page crawled after seeding before branching, so the refresh diff is still hunk-only", async () => {
    const sections: PageSection[] = [
      { heading: "", anchor: "__intro", level: 1, order: 0, markdown: "Late pages still get refreshed." },
      { heading: "Details", anchor: "details", level: 2, order: 1, markdown: "The original detail sentence." },
    ];
    const url = `${fx.site.siteUrl}/blogs/late-page`;
    const markdown = renderSectionsMarkdown("Late page", sections);
    const [late] = await db
      .insert(pages)
      .values({
        workspaceId: ws.id,
        url,
        path: "/blogs/late-page",
        pageType: "blog",
        title: "Late page",
        h1: "Late page",
        canonicalUrl: url,
        httpStatus: 200,
        contentHash: "late",
        wordCount: 8,
        markdown,
        sections,
        internalLinks: [],
        externalLinks: [],
        rawHtmlBytes: 100,
        lastCrawledAt: new Date(),
      })
      .returning();
    const hunk: RefreshHunk = {
      sectionHeading: "Details",
      anchor: "details",
      changeType: "tighten_structure",
      originalText: "The original detail sentence.",
      proposedText: "The tightened detail sentence.",
      rationale: "clarity",
      evidenceSignals: [],
      citedUrls: [],
      riskLevel: "low",
    };
    const lateReq = requestFor(late!, [hunk]);
    const res = await adapter.publish(lateReq);
    expect(res.details).toMatchObject({ addedSnapshot: true, files: ["content/blogs/late-page.md"] });
    expect(changedLines(res.details.diff as string)).toEqual({ removed: ["The original detail sentence."], added: ["The tightened detail sentence."] });
  });

  it("healthCheck reports the seeded mirror", async () => {
    const h = await adapter.healthCheck();
    expect(h).toMatchObject({ adapterType: "github_pr", mode: "local", ok: true });
    expect(h.details).toMatchObject({ seeded: true, merges: 2 });
  });
});

function rollbackReq(req: PublishRequest, mergeSha: string, filePath: string): RollbackRequest {
  return {
    workspaceId: req.workspaceId,
    runId: req.runId,
    idempotencyKey: req.idempotencyKey,
    page: req.page,
    publication: { id: crypto.randomUUID(), externalRef: mergeSha, payload: { details: { mergeSha, path: filePath } } },
    before: req.before,
    after: req.after,
  };
}

/* ------------------------------------------------------------------ */
/* Remote mode against an in-process GitHub REST v3 server             */
/* ------------------------------------------------------------------ */

interface FakeCommit {
  sha: string;
  message: string;
  tree: string;
  parents: string[];
  author: unknown;
}
interface FakePull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  title: string;
  body: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  maintainer_can_modify: boolean;
}
interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

/** Minimal, stateful GitHub: blobs, flat trees, commits, branch refs, pull requests. */
class FakeGitHub {
  readonly blobs = new Map<string, string>();
  readonly trees = new Map<string, Map<string, string>>();
  readonly commits = new Map<string, FakeCommit>();
  readonly refs = new Map<string, string>();
  readonly pulls: FakePull[] = [];
  readonly requests: Recorded[] = [];
  server!: Server;
  apiUrl = "";

  constructor(
    readonly repo: string,
    readonly token: string,
    files: Record<string, string>,
  ) {
    const tree = new Map<string, string>();
    for (const [p, content] of Object.entries(files)) tree.set(p, this.putBlob(content));
    const treeSha = this.putTree(tree);
    const c = this.putCommit({ message: "initial content", tree: treeSha, parents: [], author: null });
    this.refs.set("main", c);
  }

  putBlob(content: string): string {
    const sha = sha1(`blob ${content}`);
    this.blobs.set(sha, content);
    return sha;
  }
  putTree(entries: Map<string, string>): string {
    const sha = sha1(`tree ${JSON.stringify([...entries].sort())}`);
    this.trees.set(sha, new Map(entries));
    return sha;
  }
  putCommit(c: Omit<FakeCommit, "sha">): string {
    const sha = sha1(`commit ${JSON.stringify(c)} ${this.commits.size}`);
    this.commits.set(sha, { sha, ...c });
    return sha;
  }
  fileAt(ref: string, filePath: string): string | null {
    const commitSha = this.refs.get(ref) ?? ref;
    const commit = this.commits.get(commitSha);
    const blob = commit ? this.trees.get(commit.tree)?.get(filePath) : undefined;
    return blob ? this.blobs.get(blob)! : null;
  }
  /** What a human pressing "Merge" does: a merge commit on base with the head's tree. */
  merge(number: number): void {
    const pr = this.pulls.find((p) => p.number === number)!;
    const head = this.commits.get(pr.head.sha)!;
    const sha = this.putCommit({ message: `Merge pull request #${number}`, tree: head.tree, parents: [this.refs.get(pr.base.ref)!, head.sha], author: null });
    this.refs.set(pr.base.ref, sha);
    Object.assign(pr, { state: "closed", merged_at: new Date().toISOString(), merge_commit_sha: sha });
  }
  writes(): Recorded[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as unknown) : undefined;
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : v;
        const url = new URL(req.url ?? "/", "http://x");
        this.requests.push({ method: req.method ?? "GET", path: `${url.pathname}${url.search}`, headers, body });
        const send = (status: number, data: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (headers.authorization !== `Bearer ${this.token}`) return send(401, { message: "Bad credentials" });
        const prefix = `/repos/${this.repo}`;
        if (!url.pathname.startsWith(prefix)) return send(404, { message: "Not Found" });
        const route = url.pathname.slice(prefix.length);
        try {
          const out = this.route(req.method ?? "GET", route, url.searchParams, body as Record<string, unknown> | undefined);
          send(out[0], out[1]);
        } catch (err) {
          send(500, { message: String(err) });
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.apiUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  private commitJson(c: FakeCommit) {
    return { sha: c.sha, message: c.message, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) };
  }

  private route(method: string, route: string, q: URLSearchParams, body: Record<string, unknown> | undefined): [number, unknown] {
    const nf: [number, unknown] = [404, { message: "Not Found" }];
    if (method === "GET" && route === "") {
      return [200, { full_name: this.repo, default_branch: "main", permissions: { push: true, admin: false } }];
    }
    let m = /^\/git\/ref\/heads\/(.+)$/.exec(route);
    if (method === "GET" && m) {
      const branch = decodeURIComponent(m[1]!);
      const sha = this.refs.get(branch);
      return sha ? [200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } }] : nf;
    }
    m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(route);
    if (method === "GET" && m) {
      const c = this.commits.get(m[1]!);
      return c ? [200, this.commitJson(c)] : nf;
    }
    m = /^\/contents\/(.+)$/.exec(route);
    if (method === "GET" && m) {
      const filePath = m[1]!.split("/").map(decodeURIComponent).join("/");
      const ref = q.get("ref") ?? "main";
      const content = this.fileAt(ref, filePath);
      if (content === null) return nf;
      return [200, { type: "file", path: filePath, sha: sha1(`blob ${content}`), encoding: "base64", content: Buffer.from(content).toString("base64") }];
    }
    if (method === "POST" && route === "/git/blobs") {
      if (typeof body?.content !== "string" || body.encoding !== "utf-8") return [422, { message: "Invalid blob" }];
      return [201, { sha: this.putBlob(body.content) }];
    }
    if (method === "POST" && route === "/git/trees") {
      const baseTree = this.trees.get(String(body?.base_tree));
      const entries = body?.tree as { path: string; mode: string; type: string; sha: string | null }[] | undefined;
      if (!baseTree || !Array.isArray(entries)) return [422, { message: "Invalid tree" }];
      const next = new Map(baseTree);
      for (const e of entries) {
        if (e.mode !== "100644" || e.type !== "blob") return [422, { message: "bad tree entry" }];
        if (e.sha === null) next.delete(e.path);
        else if (this.blobs.has(e.sha)) next.set(e.path, e.sha);
        else return [422, { message: `unknown blob ${e.sha}` }];
      }
      return [201, { sha: this.putTree(next) }];
    }
    if (method === "POST" && route === "/git/commits") {
      const parents = body?.parents as string[] | undefined;
      if (typeof body?.message !== "string" || !this.trees.has(String(body.tree)) || !Array.isArray(parents) || !parents.every((p) => this.commits.has(p))) {
        return [422, { message: "Invalid commit" }];
      }
      const sha = this.putCommit({ message: body.message, tree: String(body.tree), parents, author: body.author });
      return [201, this.commitJson(this.commits.get(sha)!)];
    }
    if (method === "POST" && route === "/git/refs") {
      const ref = String(body?.ref ?? "");
      if (!ref.startsWith("refs/heads/") || !this.commits.has(String(body?.sha))) return [422, { message: "Invalid ref" }];
      const branch = ref.slice("refs/heads/".length);
      if (this.refs.has(branch)) return [422, { message: "Reference already exists" }];
      this.refs.set(branch, String(body?.sha));
      return [201, { ref, object: { sha: body?.sha, type: "commit" } }];
    }
    if (method === "GET" && route === "/pulls") {
      const head = q.get("head");
      const state = q.get("state") ?? "open";
      return [
        200,
        this.pulls.filter((p) => (!head || `${this.repo.split("/")[0]}:${p.head.ref}` === head) && (state === "all" || p.state === state)),
      ];
    }
    if (method === "POST" && route === "/pulls") {
      const head = String(body?.head);
      const base = String(body?.base);
      if (!this.refs.has(head) || !this.refs.has(base) || typeof body?.title !== "string") return [422, { message: "Validation Failed" }];
      const number = this.pulls.length + 1;
      const pr: FakePull = {
        number,
        html_url: `https://github.example/${this.repo}/pull/${number}`,
        state: "open",
        title: body.title,
        body: String(body.body ?? ""),
        merged_at: null,
        merge_commit_sha: null,
        head: { ref: head, sha: this.refs.get(head)! },
        base: { ref: base, sha: this.refs.get(base)! },
        maintainer_can_modify: Boolean(body.maintainer_can_modify),
      };
      this.pulls.push(pr);
      return [201, pr];
    }
    m = /^\/pulls\/(\d+)$/.exec(route);
    if (m) {
      const pr = this.pulls.find((p) => p.number === Number(m![1]));
      if (!pr) return nf;
      if (method === "GET") return [200, pr];
      if (method === "PATCH") {
        if (body?.state === "closed") pr.state = "closed";
        return [200, pr];
      }
    }
    return nf;
  }
}

describe("GitHubPrAdapter — remote mode (GitHub REST v3 wire protocol)", () => {
  const REPO = "acme/content";
  const TOKEN = "test-token";
  let gh: FakeGitHub;
  let adapter: GitHubPrAdapter;
  let req: PublishRequest;
  let filePath: string;
  let originalBlob: string;

  beforeAll(async () => {
    filePath = contentPathFor(target.path);
    req = requestFor(target, cannedDraft(fx.site, fx.factId).hunks);
    const original = renderContentFile(target, req.before);
    gh = new FakeGitHub(REPO, TOKEN, { [filePath]: original, "README.md": "# content\n" });
    originalBlob = sha1(`blob ${original}`);
    await gh.start();
    adapter = new GitHubPrAdapter(db, ws, { token: TOKEN, repo: REPO, apiUrl: gh.apiUrl });
  });

  afterAll(async () => {
    await gh?.stop();
  });

  it("is selected when a token + repo are configured", () => {
    expect(adapter.mode).toBe("remote");
    expect(() => new GitHubPrAdapter(db, ws, { mode: "remote", token: "", repo: "" })).toThrow(CmsPermanentError);
  });

  it("publish: base ref → blob → tree → commit → branch ref → pull request, with auth headers on every call", async () => {
    const res = await adapter.publish(req);
    const branch = refreshBranchName(target.path, req.runId);
    expect(res.externalRef).toBe(`https://github.example/${REPO}/pull/1`);
    expect(res.details).toMatchObject({ branch, baseBranch: "main", prNumber: 1, path: filePath, baseMatched: true, reused: false, previousBlobSha: originalBlob });

    for (const r of gh.requests) {
      expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(r.headers.accept).toBe("application/vnd.github+json");
      expect(r.headers["x-github-api-version"]).toBe("2022-11-28");
    }
    expect(gh.requests.map((r) => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
      `GET /repos/${REPO}`,
      `GET /repos/${REPO}/pulls`,
      `GET /repos/${REPO}/git/ref/heads/main`,
      `GET /repos/${REPO}/contents/${filePath}`,
      `GET /repos/${REPO}/git/ref/heads/${branch}`,
      `GET /repos/${REPO}/git/commits/${gh.refs.get("main")}`,
      `POST /repos/${REPO}/git/blobs`,
      `POST /repos/${REPO}/git/trees`,
      `POST /repos/${REPO}/git/commits`,
      `POST /repos/${REPO}/git/refs`,
      `POST /repos/${REPO}/pulls`,
    ]);
    const [blob, tree, commit, ref, pull] = gh.writes();
    expect(blob!.body).toEqual({ content: renderContentFile(target, req.after), encoding: "utf-8" });
    const baseCommit = gh.commits.get(gh.refs.get("main")!)!;
    expect(tree!.body).toMatchObject({ base_tree: baseCommit.tree, tree: [{ path: filePath, mode: "100644", type: "blob" }] });
    expect(commit!.body).toMatchObject({ parents: [baseCommit.sha], author: { name: "Content Editor", email: "editor@localhost" } });
    expect((commit!.body as { message: string }).message).toContain(`Maintouch-Idempotency-Key: ${req.idempotencyKey}`);
    expect(ref!.body).toMatchObject({ ref: `refs/heads/${branch}` });
    expect(pull!.body).toMatchObject({ head: branch, base: "main", maintainer_can_modify: false });
    const prBody = (pull!.body as { body: string }).body;
    expect(prBody).toContain("```diff");
    expect(prBody).toContain(req.idempotencyKey);
    expect(prBody).toContain("+**Which tools help keep content fresh for AI search?**");

    // The PR branch really holds the refreshed file; main is untouched until a human merges.
    expect(gh.fileAt(branch, filePath)).toBe(renderContentFile(target, req.after));
    expect(gh.fileAt("main", filePath)).toBe(renderContentFile(target, req.before));
  });

  it("re-publishing the same key finds the existing PR and writes nothing", async () => {
    const writes = gh.writes().length;
    const again = await adapter.publish(req);
    expect(again.externalRef).toBe(`https://github.example/${REPO}/pull/1`);
    expect(again.details).toMatchObject({ reused: true, prNumber: 1 });
    expect(gh.writes()).toHaveLength(writes);
  });

  it("rollback of a merged PR opens a revert PR restoring the pre-publish blob; a second rollback is a no-op", async () => {
    gh.merge(1);
    expect(gh.fileAt("main", filePath)).toBe(renderContentFile(target, req.after));
    const mergedHead = gh.commits.get(gh.refs.get("main")!)!;
    const pub = (await adapter.publish(req)).details;
    const rbReq: RollbackRequest = {
      workspaceId: ws.id,
      runId: req.runId,
      idempotencyKey: req.idempotencyKey,
      page: req.page,
      publication: { id: crypto.randomUUID(), externalRef: `https://github.example/${REPO}/pull/1`, payload: { details: pub } },
      before: req.before,
      after: req.after,
    };
    const writesBefore = gh.writes().length;
    const rb = await adapter.rollback(rbReq);
    expect(rb.rollbackRef).toBe(`https://github.example/${REPO}/pull/2`);
    expect(rb.details).toMatchObject({ action: "revert_pr", revertOf: 1, prNumber: 2, reused: false, restoredBlobSha: originalBlob });
    const newWrites = gh.writes().slice(writesBefore);
    expect(newWrites.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /repos/${REPO}/git/trees`,
      `POST /repos/${REPO}/git/commits`,
      `POST /repos/${REPO}/git/refs`,
      `POST /repos/${REPO}/pulls`,
    ]);
    expect(newWrites[0]!.body).toEqual({ base_tree: mergedHead.tree, tree: [{ path: filePath, mode: "100644", type: "blob", sha: originalBlob }] });
    expect(newWrites[1]!.body).toMatchObject({ parents: [mergedHead.sha] });
    expect(newWrites[3]!.body).toMatchObject({ base: "main", title: expect.stringMatching(/^Revert "/) });
    const revertBranch = (newWrites[3]!.body as { head: string }).head;
    expect(gh.fileAt(revertBranch, filePath)).toBe(renderContentFile(target, req.before));

    const again = await adapter.rollback(rbReq);
    expect(again.rollbackRef).toBe(rb.rollbackRef);
    expect(again.details).toMatchObject({ reused: true });
    expect(gh.writes().length).toBe(writesBefore + 4);
  });

  it("rollback of a PR that was never merged closes it", async () => {
    const otherPage = { ...target, path: "/blogs/another-guide", url: `${fx.site.siteUrl}/blogs/another-guide` };
    const r2 = requestFor(otherPage, cannedDraft(fx.site, fx.factId).hunks);
    const writes = gh.writes().length;
    await expect(adapter.preview(r2)).rejects.toThrow("cannot create a new file");
    await expect(adapter.publish(r2)).rejects.toThrow("cannot create a new file");
    expect(gh.writes()).toHaveLength(writes);
    const main = gh.refs.get("main")!;
    const tree = new Map(gh.trees.get(gh.commits.get(main)!.tree));
    tree.set(contentPathFor(otherPage.path), gh.putBlob(renderContentFile(otherPage, r2.before)));
    gh.refs.set("main", gh.putCommit({ message: "Add second article", parents: [main], tree: gh.putTree(tree), author: null }));
    const pub = await adapter.publish(r2);
    expect(pub.details).toMatchObject({ baseMatched: true });
    const rb = await adapter.rollback({
      workspaceId: ws.id,
      runId: r2.runId,
      idempotencyKey: r2.idempotencyKey,
      page: r2.page,
      publication: { id: crypto.randomUUID(), externalRef: pub.externalRef, payload: { details: pub.details } },
      before: r2.before,
      after: r2.after,
    });
    expect(rb).toEqual({ rollbackRef: pub.externalRef, details: { action: "closed_unmerged_pr", prNumber: 3, repo: REPO } });
    const last = gh.writes().at(-1)!;
    expect(last).toMatchObject({ method: "PATCH", path: `/repos/${REPO}/pulls/3`, body: { state: "closed" } });
    expect(gh.pulls[2]!.state).toBe("closed");
  });

  it("preserves CMS front matter and refuses to overwrite conflicting remote edits when publishing or rolling back", async () => {
    const r = requestFor(target, cannedDraft(fx.site, fx.factId).hunks);
    const filePath = contentPathFor(target.path, "handbook/docs");
    const prefix = "---\r\nlayout: guide\r\ndraft: false\r\n---\r\n\r\n";
    const company = new FakeGitHub("publisher/documentation", TOKEN, { [filePath]: prefix + r.before.replace(/\n/g, "\r\n") + "\r\n" });
    await company.start();
    try {
      const scoped = new GitHubPrAdapter(db, { ...ws, githubTarget: { mode: "remote", repo: company.repo, contentDir: "handbook/docs" } }, { token: TOKEN, apiUrl: company.apiUrl });
      await expect(scoped.preview({ ...r, before: "out of date" })).rejects.toBeInstanceOf(CmsConflictError);
      const comparison = await scoped.compareSource(r.page.path, r.before);
      expect(comparison).toEqual({ status: "matched", repo: company.repo, branch: "main", filePath, baseSha: company.refs.get("main") });
      expect((await scoped.compareSource(r.page.path, r.before + "changed")).status).toBe("different");
      expect((await scoped.compareSource("/missing", r.before)).status).toBe("missing");
      expect(company.requests.every(request => request.method === "GET")).toBe(true);
      const preview = await scoped.preview(r);
      expect(preview.target).toBe(`${company.repo}:main:${filePath}`);
      expect(preview.resolvedBranch).toBe("main");
      await expect(scoped.publish({ ...r, before: r.before + "stale body" })).rejects.toBeInstanceOf(CmsConflictError);
      expect(company.writes()).toHaveLength(0);
      const publication = await scoped.publish(r);
      expect(publication.details.diff).toBe(preview.diff);
      company.merge(1);
      expect(company.fileAt("main", filePath)).toBe(prefix + r.after.replace(/\n/g, "\r\n") + "\r\n");
      const main = company.refs.get("main")!;
      const mergedTree = new Map(company.trees.get(company.commits.get(main)!.tree));
      mergedTree.set(filePath, company.putBlob("A newer, independently edited guide."));
      company.refs.set("main", company.putCommit({ message: "Independent revision", parents: [main], tree: company.putTree(mergedTree), author: null }));
      const writes = company.writes().length;
      await expect(scoped.rollback({
        workspaceId: ws.id, runId: r.runId, idempotencyKey: r.idempotencyKey, page: r.page,
        publication: { id: crypto.randomUUID(), externalRef: publication.externalRef, payload: { details: publication.details } },
        before: r.before, after: r.after,
      })).rejects.toBeInstanceOf(CmsConflictError);
      expect(company.writes()).toHaveLength(writes);
    } finally {
      await company.stop();
    }
  });

  it("healthCheck reports push access; a bad token is a permanent (non-retryable) failure", async () => {
    expect(await adapter.healthCheck()).toMatchObject({ ok: true, mode: "remote", details: { repo: REPO, defaultBranch: "main", canPush: true } });
    const bad = new GitHubPrAdapter(db, ws, { token: "wrong", repo: REPO, apiUrl: gh.apiUrl });
    const h = await bad.healthCheck();
    expect(h.ok).toBe(false);
    expect(h.error).toContain("401");
    const err = await bad.publish(requestFor(target, cannedDraft(fx.site, fx.factId).hunks)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CmsPermanentError);
    expect(isRetryable(err)).toBe(false);
  });
});
