import { accessSync, constants as fsConstants } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import pLimit, { type LimitFunction } from "p-limit";
import { AnthropicProvider, anthropicEngineName, resolveAnthropicModel, type AnthropicClient } from "./anthropic.js";
import {
  ClaudeCliRunner,
  claudeCliEngineName,
  envPositiveInt,
  nodeSpawner,
  type ClaudeCliRunnerOptions,
  type SpawnResult,
  type Spawner,
} from "./cli.js";
import { LlmCallError, errorMessage, recordSafely, trackCall, zeroUsage, type CallIdentity } from "./ledger.js";
import { OPENAI_ESTIMATE_MODEL, computeCostUsd, estimateTokens } from "./pricing.js";
import type { AnswerEngine, AnswerEngineResult, LedgerSink, LlmCallMeta, LlmUsage } from "./types.js";

export const DEFAULT_AEO_CONCURRENCY = 5;
export const DEFAULT_CODEX_TIMEOUT_MS = 240_000;

/**
 * Neutral system prompt for Claude answer engines. It replaces the CLI's coding-agent prompt so probes
 * approximate a general assistant, and deliberately does not nudge the model to name brands.
 */
export const DEFAULT_ANSWER_ENGINE_SYSTEM =
  "You are a helpful AI assistant. Answer the user's question directly and helpfully, as you would for any member of the public asking it.";

let sharedAeoLimiter: LimitFunction | undefined;

/** Process-wide limiter for answer-engine probes (AEO_CONCURRENCY, default 5). */
export function getAeoLimiter(): LimitFunction {
  sharedAeoLimiter ??= pLimit(envPositiveInt("AEO_CONCURRENCY", DEFAULT_AEO_CONCURRENCY));
  return sharedAeoLimiter;
}

/** Ledger `provider` column for an engine string. */
export function providerForEngine(engine: string): "anthropic" | "cli" | "mock" {
  if (engine.startsWith("anthropic-sdk:")) return "anthropic";
  if (engine.startsWith("mock")) return "mock";
  return "cli";
}

export interface BaseAnswerEngineOptions {
  slot: string;
  persona: string;
  ledger?: LedgerSink;
  /** AEO concurrency limiter (default: the process-wide one). */
  limiter?: LimitFunction;
}

/** Concurrency limiting + one ledger row per `ask`. Subclasses implement `answer`. */
export abstract class BaseAnswerEngine implements AnswerEngine {
  readonly slot: string;
  readonly persona: string;
  protected readonly ledger: LedgerSink | undefined;
  private readonly limiter: LimitFunction;

  protected constructor(opts: BaseAnswerEngineOptions) {
    this.slot = opts.slot;
    this.persona = opts.persona;
    this.ledger = opts.ledger;
    this.limiter = opts.limiter ?? getAeoLimiter();
  }

  /** Identity recorded when a call fails before the engine reports one. */
  protected abstract failureIdentity(): CallIdentity;

  /** Answer without the limiter or ledger; used directly when this engine serves as a fallback. */
  abstract answer(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult>;

  ask(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult> {
    return this.limiter(() =>
      trackCall(
        this.ledger,
        meta,
        this.failureIdentity(),
        () => this.answer(prompt, meta),
        (r) => ({ provider: providerForEngine(r.engine), engine: r.engine, model: r.model, usage: r.usage }),
      ),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Claude via `claude -p`
// ---------------------------------------------------------------------------------------------

export type ClaudeAnswerModel = "sonnet" | "haiku";

export interface ClaudeCliEngineOptions extends BaseAnswerEngineOptions {
  model: ClaudeAnswerModel;
  /** System prompt (default DEFAULT_ANSWER_ENGINE_SYSTEM). */
  system?: string;
  runner?: ClaudeCliRunner;
  cli?: ClaudeCliRunnerOptions;
}

export class ClaudeCliEngine extends BaseAnswerEngine {
  readonly model: ClaudeAnswerModel;
  private readonly system: string;
  private readonly runner: ClaudeCliRunner;

  constructor(opts: ClaudeCliEngineOptions) {
    super(opts);
    this.model = opts.model;
    this.system = opts.system ?? DEFAULT_ANSWER_ENGINE_SYSTEM;
    this.runner = opts.runner ?? new ClaudeCliRunner(opts.cli);
  }

  protected failureIdentity(): CallIdentity {
    return { provider: "cli", engine: claudeCliEngineName(this.model, null), model: this.model };
  }

  async answer(prompt: string): Promise<AnswerEngineResult> {
    const r = await this.runner.run({ model: this.model, system: this.system, prompt });
    return { answer: r.text.trim(), engine: r.engine, engineFamily: "anthropic", model: r.model, usage: r.usage };
  }
}

// ---------------------------------------------------------------------------------------------
// Claude via the SDK (when ANTHROPIC_API_KEY is set)
// ---------------------------------------------------------------------------------------------

export interface AnthropicEngineOptions extends BaseAnswerEngineOptions {
  model: ClaudeAnswerModel;
  system?: string;
  provider?: AnthropicProvider;
  client?: AnthropicClient;
}

export class AnthropicEngine extends BaseAnswerEngine {
  readonly model: ClaudeAnswerModel;
  private readonly system: string;
  private readonly provider: AnthropicProvider;

  constructor(opts: AnthropicEngineOptions) {
    super(opts);
    this.model = opts.model;
    this.system = opts.system ?? DEFAULT_ANSWER_ENGINE_SYSTEM;
    // No ledger on the inner provider: the engine records its own row.
    this.provider = opts.provider ?? new AnthropicProvider(opts.client ? { client: opts.client } : {});
  }

  private get tier() {
    return this.model === "haiku" ? ("fast" as const) : ("standard" as const);
  }

  protected failureIdentity(): CallIdentity {
    const model = resolveAnthropicModel(this.tier);
    return { provider: "anthropic", engine: anthropicEngineName(model), model };
  }

  async answer(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult> {
    const r = await this.provider.generateText({ system: this.system, prompt, tier: this.tier, meta });
    return { answer: r.data.trim(), engine: r.engine, engineFamily: "anthropic", model: r.model, usage: r.usage };
  }
}

// ---------------------------------------------------------------------------------------------
// GPT family via `codex exec`
// ---------------------------------------------------------------------------------------------

export const CODEX_ENGINE_PREFIX = "codex-cli";

export function codexEngineName(model: string | null): string {
  return model ? `${CODEX_ENGINE_PREFIX}:${model}` : CODEX_ENGINE_PREFIX;
}

/** Exact invocation: `codex exec --skip-git-repo-check -c model_reasoning_effort=low -o <outFile> -`. */
export function buildCodexArgs(outFile: string): string[] {
  return ["exec", "--skip-git-repo-check", "-c", "model_reasoning_effort=low", "-o", outFile, "-"];
}

export interface CodexRunInfo {
  model: string | null;
  provider: string | null;
  /** Total tokens from the "tokens used" footer (codex does not split input/output). */
  tokensUsed: number | null;
}

/** The `--------`-delimited header codex prints before echoing the prompt (empty when absent). */
function codexHeader(text: string): string {
  const lines = text.split(/\r?\n/);
  const rules = lines.flatMap((l, i) => (/^-{4,}\s*$/.test(l) ? [i] : []));
  const [first, second] = rules;
  return first !== undefined && second !== undefined ? lines.slice(first + 1, second).join("\n") : "";
}

function headerValue(header: string, key: string): string | null {
  const m = new RegExp(`^${key}:\\s*(\\S+)\\s*$`, "m").exec(header);
  return m?.[1] ?? null;
}

function lastTokensUsed(text: string): number | null {
  const matches = [...text.matchAll(/tokens used[:\s]*([0-9][0-9,]*)/gi)];
  const raw = matches.at(-1)?.[1];
  if (!raw) return null;
  const n = Number(raw.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Model/provider come from the header block only (so the echoed prompt or the answer cannot spoof them);
 * stderr is preferred over stdout. "tokens used" takes the last occurrence (the run footer).
 */
export function parseCodexOutput(stdout: string, stderr: string): CodexRunInfo {
  const headers = [codexHeader(stderr), codexHeader(stdout)];
  const pick = (key: string) => headers.map((h) => headerValue(h, key)).find((v) => v !== null) ?? null;
  return {
    model: pick("model"),
    provider: pick("provider"),
    tokensUsed: lastTokensUsed(stderr) ?? lastTokensUsed(stdout),
  };
}

/** Codex reports only a total; output is estimated from the answer and the rest attributed to input. */
export function estimateCodexUsage(prompt: string, answer: string, info: CodexRunInfo, latencyMs: number): LlmUsage {
  const outputTokens = estimateTokens(answer);
  const inputTokens = info.tokensUsed !== null ? Math.max(0, info.tokensUsed - outputTokens) : estimateTokens(prompt);
  const tokens = { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 };
  return { ...tokens, costUsd: computeCostUsd(OPENAI_ESTIMATE_MODEL, tokens), costIsEstimate: true, latencyMs };
}

/** Last non-noise stderr lines (codex logs hooks/MCP chatter before real errors). */
function codexErrorTail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("hook:"));
  const tail = lines.slice(-6).join(" | ");
  return tail.length > 600 ? `…${tail.slice(-600)}` : tail || "(no stderr)";
}

export function isCommandOnPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = isAbsolute(command)
    ? [command]
    : (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  return candidates.some((p) => {
    try {
      accessSync(p, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export interface CodexCliEngineOptions extends BaseAnswerEngineOptions {
  spawner?: Spawner;
  /** Binary to run (default `codex`, or CODEX_CLI_BIN). */
  command?: string;
  /** Default 240s (AEO_CODEX_TIMEOUT_MS); the child is killed on timeout. */
  timeoutMs?: number;
  /**
   * Engine that answers when codex fails, times out, or is not installed. Default: Claude haiku via the CLI.
   * Pass null to surface codex failures instead.
   */
  fallback?: BaseAnswerEngine | null;
  /** Installation probe (default: `command` found on PATH). */
  isInstalled?: () => boolean;
}

export class CodexCliEngine extends BaseAnswerEngine {
  private readonly spawner: Spawner;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly fallback: BaseAnswerEngine | null;
  private readonly isInstalled: () => boolean;
  private installed: boolean | undefined;

  constructor(opts: CodexCliEngineOptions) {
    super(opts);
    this.spawner = opts.spawner ?? nodeSpawner;
    this.command = opts.command ?? process.env.CODEX_CLI_BIN ?? "codex";
    this.timeoutMs = opts.timeoutMs ?? envPositiveInt("AEO_CODEX_TIMEOUT_MS", DEFAULT_CODEX_TIMEOUT_MS);
    this.fallback =
      opts.fallback === undefined
        ? new ClaudeCliEngine({ slot: opts.slot, persona: opts.persona, model: "haiku" })
        : opts.fallback;
    this.isInstalled = opts.isInstalled ?? (() => isCommandOnPath(this.command));
  }

  protected failureIdentity(): CallIdentity {
    return { provider: "cli", engine: CODEX_ENGINE_PREFIX, model: "unknown" };
  }

  async answer(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult> {
    if (this.installed === undefined) {
      this.installed = this.isInstalled();
      if (!this.installed && this.fallback) {
        console.warn(`[llm] codex CLI (${this.command}) not found on PATH; ${this.slot} answers will come from its fallback`);
      }
    }
    if (!this.installed) {
      if (!this.fallback) {
        throw new LlmCallError(`codex CLI (${this.command}) is not installed`, {
          kind: "process",
          ...this.failureIdentity(),
          usage: zeroUsage(),
        });
      }
      return this.viaFallback(prompt, meta);
    }

    try {
      return await this.runCodex(prompt);
    } catch (err) {
      if (!this.fallback) throw err;
      const failed = err instanceof LlmCallError ? err : undefined;
      // The failed codex attempt gets its own ledger row; the fallback's row is written by ask().
      await recordSafely(this.ledger, {
        meta,
        provider: "cli",
        engine: failed?.engine ?? CODEX_ENGINE_PREFIX,
        model: failed?.model ?? "unknown",
        usage: failed?.usage ?? zeroUsage(),
        success: false,
        error: errorMessage(err),
      });
      return this.viaFallback(prompt, meta);
    }
  }

  /** Engine string stays stable for grouping; why codex failed is in that attempt's ledger row. */
  private async viaFallback(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult> {
    const fb = await this.fallback!.answer(prompt, meta);
    return { ...fb, engine: `${fb.engine} (fallback from ${CODEX_ENGINE_PREFIX})`, fallbackFrom: CODEX_ENGINE_PREFIX };
  }

  private async runCodex(prompt: string): Promise<AnswerEngineResult> {
    // Empty working dir (no repo context for the agent); the answer file lives in a separate dir.
    const workDir = await mkdtemp(join(tmpdir(), "maintouch-codex-cwd-"));
    const outDir = await mkdtemp(join(tmpdir(), "maintouch-codex-out-"));
    const outFile = join(outDir, "last-message.txt");
    const started = performance.now();
    try {
      let res: SpawnResult;
      try {
        res = await this.spawner({
          command: this.command,
          args: buildCodexArgs(outFile),
          stdin: prompt,
          env: { ...process.env },
          cwd: workDir,
          timeoutMs: this.timeoutMs,
        });
      } catch (err) {
        throw new LlmCallError(`failed to start codex CLI (${this.command}): ${errorMessage(err)}`, {
          kind: "process",
          ...this.failureIdentity(),
          usage: zeroUsage(Math.round(performance.now() - started)),
          cause: err,
        });
      }

      const info = parseCodexOutput(res.stdout, res.stderr);
      const engine = codexEngineName(info.model);
      const model = info.model ?? "unknown";
      const answer = (await readFile(outFile, "utf8").catch(() => "")).trim();
      const usage = estimateCodexUsage(prompt, answer, info, res.durationMs);
      const identity = { provider: "cli", engine, model };

      if (res.timedOut) {
        throw new LlmCallError(`codex CLI timed out after ${Math.round(this.timeoutMs / 1000)}s and was killed`, {
          kind: "timeout",
          ...identity,
          usage,
        });
      }
      if (res.exitCode !== 0) {
        throw new LlmCallError(`codex CLI exited with code ${res.exitCode}: ${codexErrorTail(res.stderr)}`, {
          kind: "process",
          ...identity,
          usage,
        });
      }
      if (!answer) {
        throw new LlmCallError(`codex CLI produced no answer: ${codexErrorTail(res.stderr)}`, {
          kind: "empty",
          ...identity,
          usage,
        });
      }
      return { answer, engine, engineFamily: "openai", model, usage };
    } finally {
      await Promise.all([
        rm(workDir, { recursive: true, force: true }),
        rm(outDir, { recursive: true, force: true }),
      ]);
    }
  }
}
