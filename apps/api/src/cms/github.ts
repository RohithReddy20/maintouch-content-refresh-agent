/**
 * GitHubPrAdapter (product spec §2.7, primary demo adapter).
 *
 * Remote mode (GITHUB_TOKEN + GITHUB_REPO): GitHub REST v3 over fetch — base ref → blob → tree → commit → branch
 * ref → pull request. Rollback opens a revert PR (a new branch from the base branch whose tree restores the file's
 * pre-publish blob), or closes the PR if it was never merged.
 *
 * Local mirror mode (default): a real git repository per workspace at `<mirrorRoot>/<workspaceId>/` holding a bare
 * `origin.git` (the "live" CMS) and a scratch `checkout/`. `main` is seeded with one Markdown file per crawled page.
 * Publish = branch `refresh/<slug>-<shortRunId>` from main → commit → `merge --no-ff` into main → push both (the
 * merged PR is what is live). Rollback = `git revert -m 1 <mergeSha>` on main → push. origin is the source of truth:
 * every operation starts by resetting the checkout to origin/main, so a crash mid-operation leaves nothing behind
 * that the next attempt does not overwrite. Idempotency is by commit-message trailers found with `git log --grep`.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq, lt, sql } from "drizzle-orm";
import { renderSectionsMarkdown, unifiedDiff } from "@maintouch/shared";
import { pages } from "../db/schema.js";
import { DATA_DIR } from "../lib/crypto.js";
import type { WorkspaceRow } from "../refresh/context.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import {
  contentPathFor,
  firstLine,
  hunkSummaryLines,
  refreshBranchName,
  renderContentFile,
  replaceContentBody,
  revertBranchName,
  stripFrontMatter,
  trailers,
} from "./document.js";
import { resolveGitHubTarget } from "./github-target.js";
import { contentAuthor, gitOut, runGit, type GitTarget } from "./git.js";
import {
  CmsConflictError,
  CmsError,
  CmsPermanentError,
  type CmsAdapter,
  type CmsHealth,
  type GitHubPrAdapterOptions,
  type PreviewResult,
  type PublishRequest,
  type PublishResult,
  type RollbackRequest,
  type RollbackResult,
} from "./types.js";

export const DEFAULT_MIRROR_ROOT = path.join(DATA_DIR, "content-mirror");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{40}$/;

function recordOf(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** PublishResult.details persisted at publish time (cms_publications.payload.details). */
function publishedDetails(payload: unknown): Record<string, unknown> {
  return recordOf(recordOf(payload).details);
}

export class GitHubPrAdapter implements CmsAdapter {
  readonly type = "github_pr" as const;
  readonly mode: "local" | "remote";
  private readonly impl: LocalMirror | RemoteGitHub;

  constructor(db: DbExecutor, workspace: WorkspaceRow, opts: GitHubPrAdapterOptions = {}) {
    const token = opts.token ?? process.env.GITHUB_TOKEN ?? "";
    const target = resolveGitHubTarget(workspace.githubTarget, opts);
    const { contentDir } = target;
    this.mode = target.mode;
    if (target.mode === "remote") {
      this.impl = new RemoteGitHub({
        token,
        repo: target.repo,
        apiUrl: (opts.apiUrl ?? process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
        baseBranch: target.baseBranch,
        contentDir,
        fetchImpl: opts.fetch ?? fetch,
        timeoutMs: opts.timeoutMs ?? 30_000,
      });
    } else {
      this.impl = new LocalMirror(db, workspace, path.resolve(opts.mirrorRoot ?? DEFAULT_MIRROR_ROOT), contentDir);
    }
  }

  async compareSource(pagePath: string, before: string) {
    if (!(this.impl instanceof RemoteGitHub)) throw new CmsPermanentError("This website uses a local mirror.");
    return this.impl.compareSource(pagePath, before);
  }

  preview(req: PublishRequest): Promise<PreviewResult> {
    return this.impl.preview(req);
  }
  publish(req: PublishRequest): Promise<PublishResult> {
    return this.impl.publish(req);
  }
  rollback(req: RollbackRequest): Promise<RollbackResult> {
    return this.impl.rollback(req);
  }
  healthCheck(): Promise<CmsHealth> {
    return this.impl.healthCheck();
  }
}

/* ------------------------------------------------------------------ */
/* Local mirror                                                        */
/* ------------------------------------------------------------------ */

export interface MirrorPaths {
  base: string;
  origin: string;
  checkout: string;
}

export function mirrorPaths(mirrorRoot: string, workspaceId: string): MirrorPaths {
  if (!UUID_RE.test(workspaceId)) throw new CmsPermanentError(`invalid workspace id for content mirror: ${workspaceId}`);
  const base = path.join(path.resolve(mirrorRoot), workspaceId.toLowerCase());
  return { base, origin: path.join(base, "origin.git"), checkout: path.join(base, "checkout") };
}

/** In-process serialization per mirror (the advisory lock below covers other processes). */
const mirrorQueues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = mirrorQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  mirrorQueues.set(key, tail);
  void tail.then(() => {
    if (mirrorQueues.get(key) === tail) mirrorQueues.delete(key);
  });
  return next;
}

class LocalMirror implements CmsAdapter {
  readonly type = "github_pr" as const;
  readonly mode = "local";
  private readonly paths: MirrorPaths;
  private readonly O: GitTarget;
  private readonly C: GitTarget;

  constructor(
    private readonly db: DbExecutor,
    private readonly workspace: WorkspaceRow,
    mirrorRoot: string,
    private readonly contentDir: string,
  ) {
    this.paths = mirrorPaths(mirrorRoot, workspace.id);
    this.O = { cwd: this.paths.base, gitDir: this.paths.origin };
    this.C = { cwd: this.paths.checkout, gitDir: path.join(this.paths.checkout, ".git"), workTree: this.paths.checkout };
  }

  /** Mirror mutations run one at a time: in-process queue + a Postgres advisory lock (other processes). */
  private locked<T>(fn: (db: DbExecutor) => Promise<T>): Promise<T> {
    return serialize(this.paths.base, () =>
      this.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`maintouch:cms-mirror:${this.paths.base}`}))`);
        return fn(tx);
      }),
    );
  }

  private async originHasMain(): Promise<boolean> {
    if (!existsSync(path.join(this.paths.origin, "HEAD"))) return false;
    const r = await runGit(["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"], this.O, { allowExitCodes: [1] });
    return r.exitCode === 0;
  }

  /** Creates origin + checkout and seeds main from the crawl on first use (idempotent, crash-safe). */
  private async ensureMirror(db: DbExecutor): Promise<{ seeded: boolean; seededPages: number }> {
    const { base, origin, checkout } = this.paths;
    await mkdir(base, { recursive: true });
    if (!existsSync(path.join(origin, "HEAD"))) {
      await runGit(["init", "--quiet", "--bare", origin], { cwd: base });
    }
    if (!existsSync(path.join(checkout, ".git", "HEAD"))) {
      await mkdir(checkout, { recursive: true });
      await runGit(["init", "--quiet", checkout], { cwd: base });
    }
    await runGit(["config", "remote.origin.url", origin], this.C);
    await runGit(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], this.C);
    if (await this.originHasMain()) return { seeded: false, seededPages: 0 };

    // Seed: a crashed earlier seed may have left a local commit that never reached origin — push it as is.
    const local = await runGit(["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"], this.C, { allowExitCodes: [1] });
    let count = 0;
    if (local.exitCode !== 0) {
      await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], this.C);
      const rows = await db
        .select({ url: pages.url, path: pages.path, title: pages.title, h1: pages.h1, sections: pages.sections })
        .from(pages)
        .where(and(eq(pages.workspaceId, this.workspace.id), lt(pages.httpStatus, 400)))
        .orderBy(pages.url);
      const written = new Set<string>();
      for (const p of rows) {
        const rel = contentPathFor(p.path, this.contentDir);
        if (written.has(rel.toLowerCase())) continue; // case-insensitive filesystems: first URL wins
        written.add(rel.toLowerCase());
        await this.writeFile(rel, renderContentFile(p, renderSectionsMarkdown(p.h1, p.sections)));
        count++;
      }
      await this.writeFile(
        "README.md",
        `# Content mirror\n\nContent for ${this.workspace.siteUrl}. One Markdown file per crawled page under ` +
          `\`${this.contentDir}/\`. Refreshes land as \`refresh/*\` branches merged into \`main\` with \`--no-ff\`; ` +
          "rollbacks are `git revert -m 1` commits.\n",
      );
      await runGit(["add", "--all"], this.C);
      await runGit(
        ["commit", "--quiet", "--cleanup=whitespace", "-m", `Seed content mirror from crawl snapshot\n\n${count} page(s) from ${this.workspace.siteUrl}`],
        this.C,
      );
    }
    await runGit(["push", "--quiet", "origin", "refs/heads/main:refs/heads/main"], this.C);
    await runGit(["symbolic-ref", "HEAD", "refs/heads/main"], this.O);
    return { seeded: true, seededPages: count };
  }

  /** Reset the scratch checkout to origin/main (discarding anything a crashed attempt left behind). */
  private async syncCheckout(): Promise<void> {
    await runGit(["fetch", "--quiet", "--prune", "origin"], this.C);
    await runGit(["merge", "--quit"], this.C, { allowExitCodes: [1, 128, 129] });
    await runGit(["revert", "--quit"], this.C, { allowExitCodes: [1, 128, 129] });
    await runGit(["checkout", "--quiet", "--force", "-B", "main", "refs/remotes/origin/main"], this.C);
    await runGit(["clean", "--quiet", "-fdx"], this.C);
  }

  private abs(rel: string): string {
    const abs = path.resolve(this.paths.checkout, rel);
    if (!abs.startsWith(this.paths.checkout + path.sep)) throw new CmsPermanentError(`content path escapes the mirror: ${rel}`);
    return abs;
  }

  private async writeFile(rel: string, content: string): Promise<void> {
    const abs = this.abs(rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  private async readFileOrNull(rel: string): Promise<string | null> {
    const abs = this.abs(rel);
    return existsSync(abs) ? readFile(abs, "utf8") : null;
  }

  private async findMergeFor(idempotencyKey: string): Promise<string | null> {
    const out = await gitOut(
      ["log", "refs/remotes/origin/main", "--merges", "--fixed-strings", `--grep=Maintouch-Idempotency-Key: ${idempotencyKey}`, "--format=%H"],
      this.C,
    );
    return out.split("\n").find((l) => SHA_RE.test(l.trim()))?.trim() ?? null;
  }

  private async mergeResult(mergeSha: string, branch: string, filePath: string, extra: Record<string, unknown> = {}): Promise<PublishResult> {
    const baseSha = await gitOut(["rev-parse", `${mergeSha}^1`], this.C);
    const commitSha = await gitOut(["rev-parse", `${mergeSha}^2`], this.C);
    const diff = (await runGit(["diff", "--no-color", baseSha, mergeSha], this.C)).stdout;
    const files = (await gitOut(["diff", "--name-only", baseSha, mergeSha], this.C)).split("\n").filter(Boolean);
    return {
      adapterType: "github_pr",
      mode: "local",
      externalRef: mergeSha,
      details: {
        branch,
        commitSha,
        mergeSha,
        baseSha,
        repoPath: this.paths.origin,
        checkoutPath: this.paths.checkout,
        path: filePath,
        files,
        diff,
        ...extra,
      },
    };
  }

  async preview(req: PublishRequest): Promise<PreviewResult> {
    const filePath = contentPathFor(req.page.path, this.contentDir);
    let current: string | null = null;
    if (await this.originHasMain()) {
      const r = await runGit(["show", `refs/heads/main:${filePath}`], this.O, { allowExitCodes: [128] });
      current = r.exitCode === 0 ? r.stdout : null;
    }
    const baseFile = current ?? renderContentFile(req.page, req.before);
    return {
      adapterType: "github_pr",
      mode: "local",
      target: `${this.paths.origin} main:${filePath}`,
      diff: unifiedDiff(baseFile, current === null ? renderContentFile(req.page, req.after) : replaceContentBody(current, req.after), filePath),
      after: req.after,
    };
  }

  publish(req: PublishRequest): Promise<PublishResult> {
    return this.locked(async (db) => {
      const seed = await this.ensureMirror(db);
      await this.syncCheckout();
      const filePath = contentPathFor(req.page.path, this.contentDir);
      const branch = refreshBranchName(req.page.path, req.runId);

      const existing = await this.findMergeFor(req.idempotencyKey);
      if (existing) return this.mergeResult(existing, branch, filePath, { reused: true });

      // The live document must still be the snapshot the hunks were drafted against.
      const current = await this.readFileOrNull(filePath);
      let addedSnapshot = false;
      if (current === null) {
        // Page crawled after the mirror was seeded: add its snapshot to main first so the refresh diff only shows hunks.
        await this.writeFile(filePath, renderContentFile(req.page, req.before));
        await runGit(["add", "--", filePath], this.C);
        await runGit(["commit", "--quiet", "--cleanup=whitespace", "-m", `Add ${filePath} from crawl snapshot\n\n${req.page.url}`], this.C);
        await runGit(["push", "--quiet", "origin", "refs/heads/main:refs/heads/main"], this.C);
        addedSnapshot = true;
      } else if (stripFrontMatter(current).replace(/\r\n/g, "\n") !== req.before.replace(/\r\n/g, "\n")) {
        throw new CmsConflictError(
          `${filePath} on main no longer matches the page snapshot this run was drafted against (an earlier publish ` +
            "is still live or the file was edited) — roll that back or recrawl before publishing",
          { path: filePath, repoPath: this.paths.origin },
        );
      }

      await runGit(["checkout", "--quiet", "-B", branch, "refs/heads/main"], this.C);
      await this.writeFile(filePath, current === null ? renderContentFile(req.page, req.after) : replaceContentBody(current, req.after));
      await runGit(["add", "--", filePath], this.C);
      const staged = await runGit(["diff", "--cached", "--quiet"], this.C, { allowExitCodes: [1] });
      if (staged.exitCode === 0) {
        throw new CmsPermanentError(`publishing run ${req.runId} would not change ${filePath}`);
      }
      const tr = trailers({ runId: req.runId, idempotencyKey: req.idempotencyKey, revisionHash: req.revisionHash, event: "publish" });
      const subject = `refresh(${req.page.path}): ${firstLine(req.summary, 60) || `${req.hunks.length} surgical edit(s)`}`;
      const body = [req.summary.trim(), hunkSummaryLines(req.hunks).join("\n")].filter(Boolean).join("\n\n");
      await runGit(["commit", "--quiet", "--cleanup=whitespace", "-m", `${subject}\n\n${body}\n\n${tr}`], this.C);
      await runGit(["checkout", "--quiet", "main"], this.C);
      await runGit(
        [
          "merge",
          "--quiet",
          "--no-ff",
          "--no-edit",
          "--cleanup=whitespace",
          "-m",
          `Merge ${branch}: refresh ${req.page.path}\n\n${req.page.url}\n${req.hunks.length} hunk(s), revision ${req.revisionHash.slice(0, 12)}\n\n${tr}`,
          branch,
        ],
        this.C,
      );
      await runGit(
        ["push", "--quiet", "--atomic", "origin", "refs/heads/main:refs/heads/main", `+refs/heads/${branch}:refs/heads/${branch}`],
        this.C,
      );
      const mergeSha = await gitOut(["rev-parse", "HEAD"], this.C);
      return this.mergeResult(mergeSha, branch, filePath, { reused: false, seededMirror: seed.seeded, addedSnapshot });
    });
  }

  rollback(req: RollbackRequest): Promise<RollbackResult> {
    return this.locked(async (db) => {
      await this.ensureMirror(db);
      await this.syncCheckout();
      const details = publishedDetails(req.publication.payload);
      const mergeSha = typeof details.mergeSha === "string" ? details.mergeSha : (req.publication.externalRef ?? "");
      if (!SHA_RE.test(mergeSha)) throw new CmsPermanentError(`publication ${req.publication.id} has no merge SHA to revert`);
      const filePath = typeof details.path === "string" ? details.path : contentPathFor(req.page.path, this.contentDir);
      const known = await runGit(["cat-file", "-e", `${mergeSha}^{commit}`], this.C, { allowExitCodes: [1, 128] });
      if (known.exitCode !== 0) throw new CmsPermanentError(`merge ${mergeSha} is not in the content mirror ${this.paths.origin}`);

      const found = await gitOut(
        ["log", "refs/remotes/origin/main", "--fixed-strings", `--grep=This reverts commit ${mergeSha}`, "--format=%H"],
        this.C,
      );
      const existing = found.split("\n").find((l) => SHA_RE.test(l.trim()))?.trim();
      if (existing) return this.rollbackResult(existing, mergeSha, filePath, req, true);

      const reverted = await runGit(["revert", "--no-commit", "-m", "1", mergeSha], this.C, { allowExitCodes: [1] });
      if (reverted.exitCode !== 0) {
        await runGit(["revert", "--abort"], this.C, { allowExitCodes: [1, 128] });
        throw new CmsConflictError(`git revert -m 1 ${mergeSha} conflicts with later changes to main: ${reverted.stderr.trim()}`, {
          mergeSha,
          path: filePath,
        });
      }
      const subject = await gitOut(["log", "-1", "--format=%s", mergeSha], this.C);
      const parent = await gitOut(["rev-parse", `${mergeSha}^1`], this.C);
      const staged = await runGit(["diff", "--cached", "--quiet"], this.C, { allowExitCodes: [1] });
      const tr = trailers({ runId: req.runId, idempotencyKey: req.idempotencyKey, event: "rollback" });
      await runGit(
        [
          "commit",
          "--quiet",
          "--cleanup=whitespace",
          ...(staged.exitCode === 0 ? ["--allow-empty"] : []),
          "-m",
          `Revert "${subject}"\n\nThis reverts commit ${mergeSha}, reversing\nchanges made to ${parent}.\n\n${tr}`,
        ],
        this.C,
      );
      await runGit(["push", "--quiet", "origin", "refs/heads/main:refs/heads/main"], this.C);
      const revertSha = await gitOut(["rev-parse", "HEAD"], this.C);
      return this.rollbackResult(revertSha, mergeSha, filePath, req, false);
    });
  }

  private async rollbackResult(
    revertSha: string,
    mergeSha: string,
    filePath: string,
    req: RollbackRequest,
    reused: boolean,
  ): Promise<RollbackResult> {
    const restored = await runGit(["show", `${revertSha}:${filePath}`], this.C, { allowExitCodes: [128] });
    const diff = (await runGit(["diff", "--no-color", `${revertSha}^1`, revertSha], this.C)).stdout;
    return {
      rollbackRef: revertSha,
      details: {
        revertSha,
        mergeSha,
        repoPath: this.paths.origin,
        path: filePath,
        reused,
        restoredMatchesPrePublish: restored.exitCode === 0 && stripFrontMatter(restored.stdout) === req.before,
        diff,
      },
    };
  }

  async healthCheck(): Promise<CmsHealth> {
    const details: Record<string, unknown> = { baseBranch: "main", contentDir: this.contentDir, mirrorPath: this.paths.base, repoPath: this.paths.origin, checkoutPath: this.paths.checkout };
    try {
      details.gitVersion = await gitOut(["--version"], { cwd: process.cwd() });
      const seeded = await this.originHasMain();
      details.seeded = seeded;
      if (seeded) {
        details.head = await gitOut(["rev-parse", "refs/heads/main"], this.O);
        details.commits = Number(await gitOut(["rev-list", "--count", "refs/heads/main"], this.O));
        details.merges = Number(await gitOut(["rev-list", "--merges", "--count", "refs/heads/main"], this.O));
      }
      return { adapterType: "github_pr", mode: "local", ok: true, details };
    } catch (err) {
      return { adapterType: "github_pr", mode: "local", ok: false, details, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/* ------------------------------------------------------------------ */
/* Remote (GitHub REST v3)                                             */
/* ------------------------------------------------------------------ */

interface RemoteConfig {
  token: string;
  repo: string;
  apiUrl: string;
  baseBranch: string | null;
  contentDir: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

interface GhRef {
  ref: string;
  object: { sha: string; type: string };
}
interface GhCommit {
  sha: string;
  message: string;
  tree: { sha: string };
  parents: { sha: string }[];
}
interface GhContent {
  sha: string;
  content?: string;
  encoding?: string;
}
interface GhPull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  title: string;
  body: string | null;
  merged?: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
}
interface GhRepo {
  full_name: string;
  default_branch: string;
  permissions?: { push?: boolean; admin?: boolean };
}

/** GitHub caps PR bodies at 65,536 characters. */
const MAX_PR_BODY = 60_000;

const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

class RemoteGitHub implements CmsAdapter {
  readonly type = "github_pr" as const;
  readonly mode = "remote";
  private readonly owner: string;

  constructor(private readonly cfg: RemoteConfig) {
    this.owner = cfg.repo.split("/")[0]!;
  }

  private async request<T>(method: string, route: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<T | null> {
    if (!this.cfg.token.trim()) throw new CmsPermanentError("Configure the server GITHUB_TOKEN to use this repository.");
    const url = `${this.cfg.apiUrl}/repos/${this.cfg.repo}${route}`;
    let res: Response;
    try {
      res = await this.cfg.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.cfg.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "maintouch-refresh-agent",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (err) {
      throw new CmsError(`GitHub ${method} ${route} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    if (res.status === 404 && opts.allow404) return null;
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = typeof recordOf(data).message === "string" ? String(recordOf(data).message) : text.slice(0, 300);
      const info = { status: res.status, method, route };
      if (res.status >= 500 || res.status === 429) throw new CmsError(`GitHub ${method} ${route} → ${res.status}: ${msg}`, info);
      throw new CmsPermanentError(`GitHub ${method} ${route} → ${res.status}: ${msg}`, info);
    }
    return data as T;
  }

  private async must<T>(method: string, route: string, body?: unknown): Promise<T> {
    const r = await this.request<T>(method, route, body);
    if (r === null) throw new CmsPermanentError(`GitHub ${method} ${route} returned no body`);
    return r;
  }

  private async baseBranch(): Promise<string> {
    if (this.cfg.baseBranch) return this.cfg.baseBranch;
    return (await this.must<GhRepo>("GET", "")).default_branch;
  }

  private async findPull(branch: string, idempotencyKey: string): Promise<GhPull | null> {
    const head = encodeURIComponent(`${this.owner}:${branch}`);
    const pulls = (await this.request<GhPull[]>("GET", `/pulls?state=all&head=${head}&per_page=100`)) ?? [];
    return pulls.find((p) => (p.body ?? "").includes(idempotencyKey)) ?? null;
  }

  private async fileAt(filePath: string, ref: string): Promise<GhContent | null> {
    return this.request<GhContent>("GET", `/contents/${encPath(filePath)}?ref=${encodeURIComponent(ref)}`, undefined, { allow404: true });
  }

  /**
   * Commit `entry` on top of `parentSha` on `branch` (git data API). If the branch already exists from a crashed
   * attempt with a commit carrying this idempotency key, that commit is reused; any other commit is a conflict.
   */
  private async commitOnBranch(input: {
    branch: string;
    parentSha: string;
    filePath: string;
    blobSha: string | null;
    content?: string;
    message: string;
    idempotencyKey: string;
  }): Promise<{ commitSha: string; reusedBranch: boolean }> {
    const existingRef = await this.request<GhRef>("GET", `/git/ref/heads/${encPath(input.branch)}`, undefined, { allow404: true });
    if (existingRef) {
      const c = await this.must<GhCommit>("GET", `/git/commits/${existingRef.object.sha}`);
      if (c.message.includes(input.idempotencyKey)) return { commitSha: c.sha, reusedBranch: true };
      throw new CmsConflictError(`branch ${input.branch} already exists in ${this.cfg.repo} with an unrelated commit ${c.sha}`);
    }
    const parent = await this.must<GhCommit>("GET", `/git/commits/${input.parentSha}`);
    let blobSha = input.blobSha;
    if (input.content !== undefined) {
      blobSha = (await this.must<{ sha: string }>("POST", "/git/blobs", { content: input.content, encoding: "utf-8" })).sha;
    }
    const tree = await this.must<{ sha: string }>("POST", "/git/trees", {
      base_tree: parent.tree.sha,
      tree: [{ path: input.filePath, mode: "100644", type: "blob", sha: blobSha }],
    });
    const now = new Date().toISOString();
    const identity = { ...contentAuthor(), date: now };
    const commit = await this.must<GhCommit>("POST", "/git/commits", {
      message: input.message,
      tree: tree.sha,
      parents: [input.parentSha],
      author: identity,
      committer: identity,
    });
    await this.must<GhRef>("POST", "/git/refs", { ref: `refs/heads/${input.branch}`, sha: commit.sha });
    return { commitSha: commit.sha, reusedBranch: false };
  }

  /** Read only the configured Markdown file at one fixed commit. Never guess a nearby URL or create a file. */
  private async readSource(filePath: string, base: string, before: string) {
    const ref = await this.must<GhRef>("GET", `/git/ref/heads/${encPath(base)}`);
    const baseSha = ref.object.sha;
    const file = await this.fileAt(filePath, baseSha);
    if (!file) return { status: "missing" as const, baseSha };
    if (file.content === undefined || file.encoding !== "base64") throw new CmsConflictError(`Cannot read ${filePath} on ${base}.`);
    const original = Buffer.from(file.content, "base64").toString("utf8");
    if (stripFrontMatter(original).replace(/\r\n/g, "\n") !== before.replace(/\r\n/g, "\n")) {
      return { status: "different" as const, baseSha };
    }
    return { status: "matched" as const, baseSha, file, original };
  }

  async compareSource(pagePath: string, before: string) {
    const filePath = contentPathFor(pagePath, this.cfg.contentDir);
    const branch = await this.baseBranch();
    const { status, baseSha } = await this.readSource(filePath, branch, before);
    return { status, baseSha, filePath, branch, repo: this.cfg.repo };
  }

  private async checkedSource(req: PublishRequest, filePath: string, base: string) {
    const source = await this.readSource(filePath, base, req.before);
    if (source.status === "missing") throw new CmsConflictError(`No file at ${filePath} on ${base}. Check the branch and content directory. Refreshing a page cannot create a new file.`);
    if (source.status === "different") {
      throw new CmsConflictError(`${filePath} on ${base} does not match the saved page. Check the source path, formatting and page version before publishing.`);
    }
    const { baseSha, file, original } = source;
    const content = replaceContentBody(original, req.after);
    return { baseSha, file, content, diff: unifiedDiff(original, content, filePath) };
  }

  async preview(req: PublishRequest): Promise<PreviewResult> {
    const filePath = contentPathFor(req.page.path, this.cfg.contentDir);
    const base = await this.baseBranch();
    const { diff } = await this.checkedSource(req, filePath, base);
    return { adapterType: "github_pr", mode: "remote", target: `${this.cfg.repo}:${base}:${filePath}`,
      resolvedBranch: base, diff, after: req.after };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const filePath = contentPathFor(req.page.path, this.cfg.contentDir);
    const branch = refreshBranchName(req.page.path, req.runId);
    const base = await this.baseBranch();
    const result = (pr: GhPull, extra: Record<string, unknown>): PublishResult => ({
      adapterType: "github_pr",
      mode: "remote",
      externalRef: pr.html_url,
      details: {
        repo: this.cfg.repo,
        branch,
        baseBranch: base,
        baseSha: pr.base.sha,
        commitSha: pr.head.sha,
        prNumber: pr.number,
        prUrl: pr.html_url,
        path: filePath,
        ...extra,
      },
    });

    const existingPr = await this.findPull(branch, req.idempotencyKey);
    if (existingPr) return result(existingPr, { reused: true });

    const { baseSha, file, content, diff } = await this.checkedSource(req, filePath, base);
    const tr = trailers({ runId: req.runId, idempotencyKey: req.idempotencyKey, revisionHash: req.revisionHash, event: "publish" });
    const title = `refresh(${req.page.path}): ${firstLine(req.summary, 60) || `${req.hunks.length} surgical edit(s)`}`;
    const { commitSha, reusedBranch } = await this.commitOnBranch({
      branch,
      parentSha: baseSha,
      filePath,
      blobSha: null,
      content,
      message: `${title}\n\n${hunkSummaryLines(req.hunks).join("\n")}\n\n${tr}`,
      idempotencyKey: req.idempotencyKey,
    });
    const diffBlock = diff.length > MAX_PR_BODY - 4000 ? `${diff.slice(0, MAX_PR_BODY - 4000)}\n… (diff truncated)` : diff;
    const body =
      `${req.summary.trim()}\n\n**Page:** ${req.page.url}\n\n${hunkSummaryLines(req.hunks).join("\n")}\n\n` +
      `\`\`\`diff\n${diffBlock}\n\`\`\`\n\n<!--\n${tr}\n-->\n`;
    const pr = await this.must<GhPull>("POST", "/pulls", { title, head: branch, base, body, maintainer_can_modify: false });
    return result({ ...pr, head: { ref: branch, sha: commitSha }, base: { ref: base, sha: baseSha } }, {
      reused: false,
      reusedBranch,
      baseMatched: true,
      previousBlobSha: file.sha,
      diff,
    });
  }

  async rollback(req: RollbackRequest): Promise<RollbackResult> {
    const details = publishedDetails(req.publication.payload);
    const prNumber = typeof details.prNumber === "number" ? details.prNumber : Number(/\/pull\/(\d+)/.exec(req.publication.externalRef ?? "")?.[1]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new CmsPermanentError(`publication ${req.publication.id} has no pull request number`);
    const filePath = typeof details.path === "string" ? details.path : contentPathFor(req.page.path, this.cfg.contentDir);
    const pr = await this.must<GhPull>("GET", `/pulls/${prNumber}`);

    if (!pr.merged_at) {
      // Never merged → nothing is live; rolling back = closing the PR.
      if (pr.state === "open") await this.must<GhPull>("PATCH", `/pulls/${prNumber}`, { state: "closed" });
      return { rollbackRef: pr.html_url, details: { action: "closed_unmerged_pr", prNumber, repo: this.cfg.repo } };
    }

    const branch = revertBranchName(req.page.path, req.runId);
    const existing = await this.findPull(branch, req.idempotencyKey);
    const result = (p: GhPull, extra: Record<string, unknown>): RollbackResult => ({
      rollbackRef: p.html_url,
      details: { action: "revert_pr", repo: this.cfg.repo, prNumber: p.number, branch, revertOf: prNumber, path: filePath, ...extra },
    });
    if (existing) return result(existing, { reused: true, commitSha: existing.head.sha });

    const base = pr.base.ref;
    const publishBaseSha = typeof details.baseSha === "string" ? details.baseSha : pr.base.sha;
    const previous = await this.fileAt(filePath, publishBaseSha);
    const head = await this.must<GhRef>("GET", `/git/ref/heads/${encPath(base)}`);
    const current = await this.fileAt(filePath, head.object.sha);
    const publishedCommit = typeof details.commitSha === "string" ? details.commitSha : pr.head.sha;
    const published = await this.fileAt(filePath, publishedCommit);
    if (!current || !published || current.sha !== published.sha) {
      throw new CmsConflictError(`${filePath} has changed since this pull request was merged. Resolve those changes before rolling back.`);
    }
    const tr = trailers({ runId: req.runId, idempotencyKey: req.idempotencyKey, event: "rollback" });
    const title = `Revert "${pr.title}"`;
    const { commitSha } = await this.commitOnBranch({
      branch,
      parentSha: head.object.sha,
      filePath,
      // Restore the exact pre-publish blob, or delete the file if the publish created it.
      blobSha: previous?.sha ?? null,
      message: `${title}\n\nThis reverts #${prNumber} (merge ${pr.merge_commit_sha ?? "unknown"}): restores ${filePath} to ${publishBaseSha}.\n\n${tr}`,
      idempotencyKey: req.idempotencyKey,
    });
    const revertPr = await this.must<GhPull>("POST", "/pulls", {
      title,
      head: branch,
      base,
      body: `Rollback of #${prNumber} (${req.page.url}). Restores \`${filePath}\` to its content at ${publishBaseSha}.\n\n<!--\n${tr}\n-->\n`,
      maintainer_can_modify: false,
    });
    return result(revertPr, { reused: false, commitSha, restoredBlobSha: previous?.sha ?? null });
  }

  async healthCheck(): Promise<CmsHealth> {
    const details: Record<string, unknown> = { repo: this.cfg.repo, apiUrl: this.cfg.apiUrl, baseBranch: this.cfg.baseBranch, contentDir: this.cfg.contentDir };
    try {
      const repo = await this.must<GhRepo>("GET", "");
      details.defaultBranch = repo.default_branch;
      details.baseBranch = this.cfg.baseBranch ?? repo.default_branch;
      details.canPush = repo.permissions?.push ?? null;
      const ok = repo.permissions?.push !== false;
      return { adapterType: "github_pr", mode: "remote", ok, details, ...(ok ? {} : { error: "token has no push permission" }) };
    } catch (err) {
      return { adapterType: "github_pr", mode: "remote", ok: false, details, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

