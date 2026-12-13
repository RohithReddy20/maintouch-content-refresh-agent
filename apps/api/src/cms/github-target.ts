import { z } from "zod";
import { DEFAULT_CONTENT_DIR } from "./document.js";
import { CmsPermanentError, type GitHubPrAdapterOptions } from "./types.js";

const Repo = z.string().trim().max(140)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/i, "Enter a repository as owner/name.")
  .refine((value) => ![".", ".."].includes(value.split("/")[1]!), "Enter a valid repository name.");
const Branch = z.string().trim().min(1).max(200)
  .regex(/^[a-z0-9_][a-z0-9._/-]*$/i, "Enter a branch name without spaces or special Git characters.")
  .refine((v) => !v.includes("..") && !v.startsWith("refs/") && v.split("/").every((s) => s && !s.startsWith(".") && !s.endsWith(".") && !s.endsWith(".lock")),
    "Enter a branch name, such as main or release/site.");
const Directory = z.string().trim().min(1).max(240)
  .regex(/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}._ -]*(?:\/[\p{L}\p{N}_-][\p{L}\p{M}\p{N}._ -]*)*$/u,
    "Use a relative content directory without hidden, empty, or parent segments.")
  .refine((v) => v.split("/").every((part) => part === part.trim() && !part.endsWith(".")), "Use plain directory names.");

export const GitHubTargetSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("inherit"), repo: z.null().optional(), baseBranch: z.null().optional(), contentDir: z.null().optional() }),
  z.strictObject({ mode: z.literal("local"), repo: z.null().optional(), baseBranch: z.null().optional(), contentDir: Directory.nullish() }),
  z.strictObject({ mode: z.literal("remote"), repo: Repo, baseBranch: Branch.nullish(), contentDir: Directory.nullish() }),
]);
export type GitHubTarget = z.infer<typeof GitHubTargetSchema>;
export type ResolvedGitHubTarget =
  | { mode: "local"; repo: null; baseBranch: null; contentDir: string }
  | { mode: "remote"; repo: string; baseBranch: string | null; contentDir: string };

/** Resolve only non-secret routing settings. Operator credentials and REST host never enter a workspace or publication row. */
function configuredTarget(saved: GitHubTarget | null, opts: GitHubPrAdapterOptions = {}): ResolvedGitHubTarget {
  const inherit = !saved || saved.mode === "inherit";
  const repo = opts.repo ?? (inherit ? process.env.GITHUB_REPO : saved.mode === "remote" ? saved.repo : "") ?? "";
  const mode = opts.mode ?? (inherit ? ((opts.token ?? process.env.GITHUB_TOKEN) && repo ? "remote" : "local") : saved.mode);
  const contentDir = opts.contentDir ?? (inherit ? process.env.GITHUB_CONTENT_DIR : saved.contentDir) ?? DEFAULT_CONTENT_DIR;
  if (mode === "local") return { mode, repo: null, baseBranch: null, contentDir };
  const baseBranch = opts.baseBranch ?? (inherit ? process.env.GITHUB_BASE_BRANCH : saved.mode === "remote" ? saved.baseBranch : null) ?? null;
  return { mode, repo, baseBranch: baseBranch || null, contentDir };
}

export function resolveGitHubTarget(saved: GitHubTarget | null, opts: GitHubPrAdapterOptions = {}): ResolvedGitHubTarget {
  const target = configuredTarget(saved, opts);
  const dir = Directory.safeParse(target.contentDir);
  if (!dir.success) throw new CmsPermanentError("Configure a safe relative GitHub content directory.");
  if (target.mode === "local") return { ...target, contentDir: dir.data };
  const repo = Repo.safeParse(target.repo);
  const branch = Branch.nullable().safeParse(target.baseBranch);
  if (!repo.success || !branch.success) throw new CmsPermanentError("GitHub remote mode needs a valid owner/name repository and base branch.");
  return { ...target, repo: repo.data, baseBranch: branch.data, contentDir: dir.data };
}

export function workspaceGitHubSettings(target: GitHubTarget | null) {
  const mode = target?.mode ?? "inherit";
  const tokenConfigured = Boolean(process.env.GITHUB_TOKEN?.trim());
  try {
    const resolved = resolveGitHubTarget(target);
    return { ...resolved, effectiveMode: resolved.mode, mode, tokenConfigured, configurationError: null };
  } catch (error) {
    // An invalid operator default may contain a full credentialed URL. Return only validated fields and a generic error.
    const configured = configuredTarget(target);
    return { mode, effectiveMode: configured.mode, tokenConfigured, repo: Repo.safeParse(configured.repo).data ?? null,
      baseBranch: Branch.safeParse(configured.baseBranch).data ?? null, contentDir: Directory.safeParse(configured.contentDir).data ?? null,
      configurationError: error instanceof CmsPermanentError ? error.message : "The GitHub publishing target is invalid." };
  }
}

/** Extract original routing from a publication. Older remote adapters persisted the repo and base in details. */
export function publishedGitHubTarget(payload: unknown): ResolvedGitHubTarget | null {
  const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
  const saved = record(payload);
  const details = record(saved.details);
  let candidate = saved.githubTarget;
  if (candidate === undefined && saved.mode === "remote") {
    candidate = { mode: "remote", repo: details.repo, baseBranch: details.baseBranch ?? null, contentDir: DEFAULT_CONTENT_DIR };
  }
  if (candidate === undefined && saved.mode === "local") candidate = { mode: "local", contentDir: DEFAULT_CONTENT_DIR };
  if (candidate === undefined) return null;
  const parsed = GitHubTargetSchema.safeParse(candidate);
  if (!parsed.success || parsed.data.mode === "inherit") throw new CmsPermanentError("The publication's original GitHub target is invalid.");
  return resolveGitHubTarget(parsed.data);
}
