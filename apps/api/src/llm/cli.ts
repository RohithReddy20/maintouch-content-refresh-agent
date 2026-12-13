import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliCancelledError, cliCommand, cliEnvironment, nodeSpawner, withTempDir, runLimited, type Spawner, type SpawnResult } from "./subprocess.js";
export { nodeSpawner, type Spawner, type SpawnRequest, type SpawnResult } from "./subprocess.js";
import pLimit, { type LimitFunction } from "p-limit";
import { z } from "zod";
import { excerpt, extractJson } from "./json.js";
import { LlmCallError, errorMessage, zeroUsage, type CallIdentity } from "./ledger.js";
import { LocalCliProvider, cliFailureHint } from "./local-provider.js";
import { computeCostUsd } from "./pricing.js";
import type {
  GenerateTextOptions,
  LedgerSink,
  LlmResult,
  LlmUsage,
  ModelTier,
} from "./types.js";

/** process.env without CLAUDECODE (equivalent to `env -u CLAUDECODE`), so nested `claude -p` runs. */
export function claudeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cliEnvironment(base);
  delete env.CLAUDECODE;
  return env;
}

export function envPositiveInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : fallback;
}

// ---------------------------------------------------------------------------------------------
// `claude -p` invocation + output parsing
// ---------------------------------------------------------------------------------------------

export type ClaudeCliModel = "haiku" | "sonnet" | "opus";

export const CLI_TIER_MODELS: Readonly<Record<ModelTier, ClaudeCliModel>> = {
  fast: "haiku",
  standard: "sonnet",
  strong: "opus",
};

export const DEFAULT_CLI_CONCURRENCY = 4;
export const DEFAULT_CLI_TIMEOUT_MS = 600_000;

const cliLimiters = new Map<number, LimitFunction>();

/** Explicit single-provider jobs run one child at a time unless the operator raises the limit. */
export function getCliTimeout(singleProvider = false): number {
  return envPositiveInt("LLM_CLI_TIMEOUT_MS", singleProvider ? 180_000 : DEFAULT_CLI_TIMEOUT_MS);
}

export function getCliLimiter(singleProvider = false): LimitFunction {
  const n = envPositiveInt("LLM_CLI_CONCURRENCY", singleProvider ? 1 : DEFAULT_CLI_CONCURRENCY);
  let limit = cliLimiters.get(n);
  if (!limit) {
    limit = pLimit(n);
    cliLimiters.set(n, limit);
  }
  return limit;
}

export function buildClaudeCliArgs(model: ClaudeCliModel, system?: string): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--model",
    model,
    "--max-turns",
    "1",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--setting-sources",
    "",
  ];
  if (system?.trim()) args.push("--system-prompt", system);
  return args;
}

export function claudeCliEngineName(alias: ClaudeCliModel, model: string | null): string {
  return model ? `claude-cli:${alias}(${model})` : `claude-cli:${alias}`;
}

const cliResultSchema = z
  .object({
    type: z.string().optional(),
    subtype: z.string().optional(),
    is_error: z.boolean().optional(),
    result: z.string().optional(),
    total_cost_usd: z.number().nullish(),
    duration_ms: z.number().nullish(),
    duration_api_ms: z.number().nullish(),
    usage: z
      .object({
        input_tokens: z.number().nullish(),
        output_tokens: z.number().nullish(),
        cache_read_input_tokens: z.number().nullish(),
        cache_creation_input_tokens: z.number().nullish(),
      })
      .loose()
      .optional(),
    modelUsage: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

export interface ParsedClaudeCliOutput {
  text: string;
  isError: boolean;
  subtype: string | null;
  /** Concrete model id from `modelUsage` (null when absent). */
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** `total_cost_usd` as reported by the CLI (null when absent). */
  totalCostUsd: number | null;
  apiDurationMs: number | null;
}

export class CliOutputParseError extends Error {
  override readonly name = "CliOutputParseError";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function locateResultObject(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new CliOutputParseError("claude CLI produced no stdout");
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    try {
      value = extractJson(trimmed);
    } catch {
      throw new CliOutputParseError(`claude CLI stdout was not JSON: ${excerpt(trimmed, 300)}`);
    }
  }
  if (Array.isArray(value)) {
    const result = [...value].reverse().find((v) => isRecord(v) && v.type === "result");
    if (!result) throw new CliOutputParseError("claude CLI JSON array contained no result message");
    return result;
  }
  return value;
}

/**
 * Parse `claude -p --output-format json` stdout. The concrete model is the `modelUsage` key matching
 * `alias` (e.g. "sonnet"), else its first key.
 */
export function parseClaudeCliStdout(stdout: string, alias?: ClaudeCliModel): ParsedClaudeCliOutput {
  const parsed = cliResultSchema.safeParse(locateResultObject(stdout));
  if (!parsed.success) {
    throw new CliOutputParseError(`claude CLI JSON had an unexpected shape: ${excerpt(z.prettifyError(parsed.error), 300)}`);
  }
  const r = parsed.data;
  const modelIds = Object.keys(r.modelUsage ?? {});
  const model = (alias ? modelIds.find((id) => id.includes(alias)) : undefined) ?? modelIds[0] ?? null;
  const subtype = r.subtype ?? null;
  return {
    text: r.result ?? "",
    isError: r.is_error === true || (subtype?.startsWith("error") ?? false),
    subtype,
    model,
    inputTokens: r.usage?.input_tokens ?? 0,
    outputTokens: r.usage?.output_tokens ?? 0,
    cacheReadTokens: r.usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: r.usage?.cache_creation_input_tokens ?? 0,
    totalCostUsd: r.total_cost_usd ?? null,
    apiDurationMs: r.duration_api_ms ?? null,
  };
}

function usageFromCli(p: ParsedClaudeCliOutput, model: string, latencyMs: number): LlmUsage {
  const tokens = {
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    cacheReadTokens: p.cacheReadTokens,
    cacheWriteTokens: p.cacheWriteTokens,
  };
  return {
    ...tokens,
    costUsd: p.totalCostUsd ?? computeCostUsd(model, tokens),
    costIsEstimate: p.totalCostUsd === null,
    latencyMs,
  };
}

export interface ClaudeCliRequest {
  model: ClaudeCliModel;
  system?: string;
  /** Full user turn; written to stdin, never argv. */
  prompt: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ClaudeCliResponse {
  text: string;
  alias: ClaudeCliModel;
  /** Concrete model id (alias when the CLI did not report one). */
  model: string;
  engine: string;
  usage: LlmUsage;
  apiDurationMs: number | null;
}

export interface ClaudeCliRunnerOptions {
  spawner?: Spawner;
  /** Binary to run (default `claude`, or CLAUDE_CLI_BIN). */
  command?: string;
  /** Per-call timeout; the child is killed when exceeded (default 600s, or LLM_CLI_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Concurrency limiter (default: the process-wide CLI limiter). */
  limiter?: LimitFunction;
}

/** One `claude -p` call: limiter, spawn, parse, and typed errors that carry any spend. */
export class ClaudeCliRunner {
  private readonly spawner: Spawner;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly limiter: LimitFunction;

  constructor(opts: ClaudeCliRunnerOptions = {}) {
    this.spawner = opts.spawner ?? nodeSpawner;
    this.command = cliCommand("claude", opts.command ?? process.env.CLAUDE_CLI_BIN);
    this.timeoutMs = opts.timeoutMs ?? envPositiveInt("LLM_CLI_TIMEOUT_MS", DEFAULT_CLI_TIMEOUT_MS);
    this.limiter = opts.limiter ?? getCliLimiter();
  }

  run(req: ClaudeCliRequest): Promise<ClaudeCliResponse> {
    return runLimited(this.limiter, req.signal, () => this.runNow(req));
  }

  private async runNow(req: ClaudeCliRequest): Promise<ClaudeCliResponse> {
    const unknownIdentity: CallIdentity = {
      provider: "cli",
      engine: claudeCliEngineName(req.model, null),
      model: req.model,
    };
    const started = performance.now();
    let res: SpawnResult;
    try {
      res = await withTempDir("maintouch-claude-", async cwd => {
        const args = buildClaudeCliArgs(req.model);
        if (req.system?.trim()) {
          // Fact stores can exceed the OS per-argument limit and contain private site content.
          const systemFile = join(cwd, "system.txt");
          await writeFile(systemFile, req.system, { mode: 0o600 });
          args.push("--system-prompt-file", systemFile);
        }
        const env = claudeChildEnv();
        if (req.maxTokens && Number.isSafeInteger(req.maxTokens) && req.maxTokens > 0) {
          const userCap = envPositiveInt("CLAUDE_CODE_MAX_OUTPUT_TOKENS", req.maxTokens, env);
          env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.min(req.maxTokens, userCap));
        }
        return this.spawner({
          command: this.command, args, stdin: req.prompt, env, cwd,
          signal: req.signal, timeoutMs: this.timeoutMs,
        });
      });
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT";
      throw new LlmCallError(missing ? "Claude CLI is missing. Install Claude Code on the worker or set CLAUDE_CLI_BIN." : `claude CLI process failed: ${errorMessage(err)}`, {
        kind: err instanceof CliCancelledError || req.signal?.aborted ? "cancelled" : "process",
        ...unknownIdentity,
        usage: zeroUsage(Math.round(performance.now() - started)),
        cause: err,
      });
    }

    if (res.timedOut) {
      throw new LlmCallError(
        `claude CLI timed out after ${Math.round(this.timeoutMs / 1000)}s and was killed` +
          (res.stderr.trim() ? `; stderr: ${excerpt(res.stderr, 300)}` : ""),
        { kind: "timeout", ...unknownIdentity, usage: zeroUsage(res.durationMs) },
      );
    }

    let parsed: ParsedClaudeCliOutput;
    try {
      parsed = parseClaudeCliStdout(res.stdout, req.model);
    } catch (err) {
      const status =
        res.exitCode === 0
          ? "returned unparseable output"
          : `exited with code ${res.exitCode}${res.signal ? ` (signal ${res.signal})` : ""}`;
      const hint = cliFailureHint("claude", res.stderr + res.stdout);
      const detail = res.stderr.trim() ? `stderr: ${excerpt(res.stderr)}` : `stdout: ${excerpt(res.stdout)}`;
      throw new LlmCallError(`claude CLI ${status}: ${hint?.message ?? detail}`, {
        kind: hint?.kind ?? (res.exitCode === 0 ? "parse" : "process"),
        ...unknownIdentity,
        usage: zeroUsage(res.durationMs),
        cause: err,
      });
    }

    const model = parsed.model ?? req.model;
    const identity: CallIdentity = { provider: "cli", engine: claudeCliEngineName(req.model, parsed.model), model };
    const usage = usageFromCli(parsed, model, res.durationMs);

    if (parsed.isError || res.exitCode !== 0) {
      const hint = cliFailureHint("claude", parsed.text + res.stderr);
      const stderrNote = res.stderr.trim() ? `; stderr: ${excerpt(res.stderr, 300)}` : "";
      throw new LlmCallError(
        `claude CLI reported an error (subtype=${parsed.subtype ?? "unknown"}, exit=${res.exitCode}): ` +
          `${hint?.message ?? ((excerpt(parsed.text) || "(no result text)") + stderrNote)}`,
        { kind: hint?.kind ?? "cli_error", ...identity, usage, rawText: parsed.text },
      );
    }
    if (!parsed.text.trim()) {
      throw new LlmCallError("claude CLI returned an empty result", { kind: "empty", ...identity, usage });
    }

    return {
      text: parsed.text,
      alias: req.model,
      model,
      engine: identity.engine,
      usage,
      apiDurationMs: parsed.apiDurationMs,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// CliProvider
// ---------------------------------------------------------------------------------------------

/**
 * System prompt for `claude -p --system-prompt`: the stable system text followed by the stable `cachedContext`
 * (Brand Profile + Fact Store). Keeping both in the system prompt makes the request prefix byte-identical across calls
 * of the same purpose, so the CLI's prompt cache is READ on later calls instead of re-written every time (M1 eval
 * §11: with the context in the user turn every refresh call wrote 65–102k cache tokens and read ~2k).
 */
export function composeSystemPrompt(opts: Pick<GenerateTextOptions, "system" | "cachedContext">): string | undefined {
  const parts = [opts.system, opts.cachedContext].filter((p): p is string => !!p?.trim());
  return parts.length ? parts.join("\n\n") : undefined;
}

/** The user turn: only the call-specific prompt (cachedContext lives in the system prompt). */
export function composeUserPrompt(opts: Pick<GenerateTextOptions, "prompt">): string {
  return opts.prompt;
}

export function describeLlmResult(r: LlmResult<unknown>): CallIdentity & { usage: LlmUsage } {
  return { provider: r.provider, engine: r.engine, model: r.model, usage: r.usage };
}

export interface CliProviderOptions extends ClaudeCliRunnerOptions {
  ledger?: LedgerSink;
  /** Pre-built runner (overrides spawner/command/timeoutMs/limiter). */
  runner?: ClaudeCliRunner;
  tierModels?: Partial<Record<ModelTier, ClaudeCliModel>>;
  name?: "cli" | "claude";
}

/** Claude Code uses the three model aliases for fast, standard and strong calls. */
export class CliProvider extends LocalCliProvider {
  private readonly runner: ClaudeCliRunner;
  private readonly tierModels: Record<ModelTier, ClaudeCliModel>;

  constructor(opts: CliProviderOptions = {}) {
    super(opts.name ?? "cli", opts.ledger);
    this.runner = opts.runner ?? new ClaudeCliRunner({
      ...opts, limiter: opts.limiter ?? getCliLimiter(this.name === "claude"),
      timeoutMs: opts.timeoutMs ?? getCliTimeout(this.name === "claude"),
    });
    this.tierModels = { ...CLI_TIER_MODELS, ...opts.tierModels };
  }

  modelFor(tier: ModelTier = "standard"): ClaudeCliModel {
    return this.tierModels[tier];
  }

  protected identity(tier?: ModelTier): CallIdentity {
    const model = this.modelFor(tier);
    return { provider: this.name, engine: claudeCliEngineName(model, null), model };
  }

  protected complete(opts: GenerateTextOptions): Promise<ClaudeCliResponse> {
    return this.runner.run({
      model: this.modelFor(opts.tier), system: composeSystemPrompt(opts),
      prompt: composeUserPrompt(opts), maxTokens: opts.maxTokens, signal: opts.signal,
    });
  }
}
