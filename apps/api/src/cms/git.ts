/**
 * Safe git runner for the local content mirror.
 *
 * - `execFile("git", args)` with argument arrays only — never a shell, never string interpolation.
 * - Hermetic: inherited GIT_* variables are dropped (a test runner started from a git hook would otherwise carry
 *   GIT_DIR pointing at the project repo), global/system config is ignored (no gpgsign, hooksPath, templates or
 *   aliases from the developer's machine), and the repository is always addressed explicitly through
 *   GIT_DIR / GIT_WORK_TREE, so git never "discovers" an enclosing repository such as this project's own.
 * - Local mirror identity can be configured independently of the operator's global git settings.
 */
import { execFile } from "node:child_process";
import { devNull } from "node:os";

export function contentAuthor(): { name: string; email: string } {
  return {
    name: process.env.CONTENT_REFRESH_AUTHOR_NAME?.trim() || "Content Editor",
    email: process.env.CONTENT_REFRESH_AUTHOR_EMAIL?.trim() || "editor@localhost",
  };
}

/** Config applied to every invocation via `-c` (wins over any repo-local config git might read). */
const HERMETIC_CONFIG = [
  "init.defaultBranch=main",
  "commit.gpgsign=false",
  "tag.gpgsign=false",
  "core.autocrlf=false",
  "core.quotepath=false",
  "core.hooksPath=" + devNull,
  "advice.detachedHead=false",
  "merge.renames=false",
];

export interface GitTarget {
  /** Working directory for the process (must exist). */
  cwd: string;
  /** Explicit repository (`.git` dir of a checkout, or a bare repo). Omit only for `init`/`clone`. */
  gitDir?: string;
  /** Explicit work tree (checkouts only). */
  workTree?: string;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class GitCommandError extends Error {
  constructor(
    readonly args: string[],
    readonly exitCode: number,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`);
    this.name = "GitCommandError";
  }
}

export function gitEnv(target: Pick<GitTarget, "gitDir" | "workTree">): NodeJS.ProcessEnv {
  const author = contentAuthor();
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return {
    ...env,
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
    ...(target.gitDir ? { GIT_DIR: target.gitDir } : {}),
    ...(target.workTree ? { GIT_WORK_TREE: target.workTree } : {}),
  };
}

/**
 * Runs git and resolves with stdout/stderr. Rejects with GitCommandError on a non-zero exit unless the code is in
 * `allowExitCodes` (e.g. `[1]` for `rev-parse --verify --quiet` misses).
 */
export function runGit(args: string[], target: GitTarget, opts: { allowExitCodes?: number[] } = {}): Promise<GitResult> {
  const fullArgs = HERMETIC_CONFIG.flatMap((c) => ["-c", c]).concat(args);
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      fullArgs,
      { cwd: target.cwd, env: gitEnv(target), maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const out = String(stdout);
        const errOut = String(stderr);
        if (!err) return resolve({ stdout: out, stderr: errOut, exitCode: 0 });
        const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : -1;
        if (code >= 0 && opts.allowExitCodes?.includes(code)) return resolve({ stdout: out, stderr: errOut, exitCode: code });
        reject(code >= 0 ? new GitCommandError(args, code, errOut, out) : err);
      },
    );
  });
}

/** stdout of a successful git command, trimmed. */
export async function gitOut(args: string[], target: GitTarget): Promise<string> {
  return (await runGit(args, target)).stdout.trim();
}
