import { spawn } from "node:child_process";
import pLimit, { type LimitFunction } from "p-limit";
import { z } from "zod";
import { excerpt, extractJson, parseStructuredText, repairInstruction, structuredOutputInstruction } from "./json.js";
import { LlmCallError, addUsage, errorMessage, trackCall, zeroUsage, type CallIdentity } from "./ledger.js";
import { computeCostUsd } from "./pricing.js";
import type {
  GenerateStructuredOptions,
  GenerateTextOptions,
  LedgerSink,
  LlmProvider,
  LlmResult,
  LlmUsage,
  ModelTier,
} from "./types.js";

// ---------------------------------------------------------------------------------------------
// Child-process runner (injectable so tests never spawn real CLIs)
// ---------------------------------------------------------------------------------------------

export interface SpawnRequest {
  command: string;
  args: string[];
  /** Written to the child's stdin, then stdin is closed. */
  stdin: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
}

export interface SpawnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** True when the child was killed because it exceeded `timeoutMs`. */
  timedOut: boolean;
  durationMs: number;
}

/** Runs a command to completion. Rejects only when the process cannot be started (e.g. ENOENT). */
export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>;

const KILL_GRACE_MS = 5_000;

export const nodeSpawner: Spawner = (req) =>
  new Promise<SpawnResult>((resolve, reject) => {
    const started = performance.now();
    const child = spawn(req.command, req.args, { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    }, req.timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        durationMs: Math.round(performance.now() - started),
      });
    });
    // EPIPE when the child exits before draining stdin; the exit code reports the real failure.
    child.stdin.on("error", () => {});
    child.stdin.end(req.stdin);
  });

/** process.env without CLAUDECODE (equivalent to `env -u CLAUDECODE`), so nested `claude -p` runs. */
export function claudeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.CLAUDECODE;
  return env;
}

export function envPositiveInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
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

let sharedCliLimiter: LimitFunction | undefined;

/** Process-wide limiter for `claude -p` children (LLM_CLI_CONCURRENCY, default 4). */
export function getCliLimiter(): LimitFunction {
  sharedCliLimiter ??= pLimit(envPositiveInt("LLM_CLI_CONCURRENCY", DEFAULT_CLI_CONCURRENCY));
  return sharedCliLimiter;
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
    this.command = opts.command ?? process.env.CLAUDE_CLI_BIN ?? "claude";
    this.timeoutMs = opts.timeoutMs ?? envPositiveInt("LLM_CLI_TIMEOUT_MS", DEFAULT_CLI_TIMEOUT_MS);
    this.limiter = opts.limiter ?? getCliLimiter();
  }

  run(req: ClaudeCliRequest): Promise<ClaudeCliResponse> {
    return this.limiter(() => this.runNow(req));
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
      res = await this.spawner({
        command: this.command,
        args: buildClaudeCliArgs(req.model, req.system),
        stdin: req.prompt,
        env: claudeChildEnv(),
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      throw new LlmCallError(`failed to start claude CLI (${this.command}): ${errorMessage(err)}`, {
        kind: "process",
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
      const detail = res.stderr.trim() ? `stderr: ${excerpt(res.stderr)}` : `stdout: ${excerpt(res.stdout)}`;
      throw new LlmCallError(`claude CLI ${status}: ${errorMessage(err)}; ${detail}`, {
        kind: res.exitCode === 0 ? "parse" : "process",
        ...unknownIdentity,
        usage: zeroUsage(res.durationMs),
        cause: err,
      });
    }

    const model = parsed.model ?? req.model;
    const identity: CallIdentity = { provider: "cli", engine: claudeCliEngineName(req.model, parsed.model), model };
    const usage = usageFromCli(parsed, model, res.durationMs);

    if (parsed.isError || res.exitCode !== 0) {
      const stderrNote = res.stderr.trim() ? `; stderr: ${excerpt(res.stderr, 300)}` : "";
      throw new LlmCallError(
        `claude CLI reported an error (subtype=${parsed.subtype ?? "unknown"}, exit=${res.exitCode}): ` +
          `${excerpt(parsed.text) || "(no result text)"}${stderrNote}`,
        { kind: "cli_error", ...identity, usage, rawText: parsed.text },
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
}

/**
 * LlmProvider backed by the local `claude -p` CLI (zero marginal cost on a subscription).
 * `maxTokens` is ignored: the CLI exposes no output cap.
 */
export class CliProvider implements LlmProvider {
  readonly name = "cli" as const;
  private readonly runner: ClaudeCliRunner;
  private readonly ledger: LedgerSink | undefined;
  private readonly tierModels: Record<ModelTier, ClaudeCliModel>;

  constructor(opts: CliProviderOptions = {}) {
    this.runner = opts.runner ?? new ClaudeCliRunner(opts);
    this.ledger = opts.ledger;
    this.tierModels = { ...CLI_TIER_MODELS, ...opts.tierModels };
  }

  modelFor(tier: ModelTier = "standard"): ClaudeCliModel {
    return this.tierModels[tier];
  }

  private failureIdentity(alias: ClaudeCliModel): CallIdentity {
    return { provider: "cli", engine: claudeCliEngineName(alias, null), model: alias };
  }

  generateText(opts: GenerateTextOptions): Promise<LlmResult<string>> {
    const alias = this.modelFor(opts.tier);
    return trackCall(
      this.ledger,
      opts.meta,
      this.failureIdentity(alias),
      async (): Promise<LlmResult<string>> => {
        const r = await this.runner.run({ model: alias, system: composeSystemPrompt(opts), prompt: composeUserPrompt(opts) });
        return { data: r.text, rawText: r.text, provider: "cli", engine: r.engine, model: r.model, usage: r.usage };
      },
      describeLlmResult,
    );
  }

  generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
    const alias = this.modelFor(opts.tier);
    const maxRepairs = Math.max(0, opts.maxRepairs ?? 1);
    return trackCall(
      this.ledger,
      opts.meta,
      this.failureIdentity(alias),
      async (): Promise<LlmResult<T>> => {
        const basePrompt = `${composeUserPrompt(opts)}\n\n${structuredOutputInstruction(opts.schemaName, opts.schema)}`;
        let prompt = basePrompt;
        let usage = zeroUsage();
        let last: { response: ClaudeCliResponse; error: string } | undefined;

        for (let attempt = 0; attempt <= maxRepairs; attempt++) {
          let response: ClaudeCliResponse;
          try {
            response = await this.runner.run({ model: alias, system: composeSystemPrompt(opts), prompt });
          } catch (err) {
            if (err instanceof LlmCallError) err.usage = addUsage(usage, err.usage);
            throw err;
          }
          usage = addUsage(usage, response.usage);
          const parsed = parseStructuredText(response.text, opts.schema);
          if (parsed.ok) {
            return {
              data: parsed.data,
              rawText: response.text,
              provider: "cli",
              engine: response.engine,
              model: response.model,
              usage,
            };
          }
          last = { response, error: parsed.error };
          // Single-turn transport: re-send the original request plus the bad output and the validation error.
          prompt = `${basePrompt}\n\n${repairInstruction(opts.schemaName, parsed.error, response.text)}`;
        }

        const engine = last?.response.engine ?? claudeCliEngineName(alias, null);
        const model = last?.response.model ?? alias;
        throw new LlmCallError(
          `${opts.schemaName}: output failed validation after ${maxRepairs + 1} attempt(s): ${excerpt(last?.error ?? "", 1000)}`,
          { kind: "validation", provider: "cli", engine, model, usage, rawText: last?.response.text ?? "" },
        );
      },
      describeLlmResult,
    );
  }
}
