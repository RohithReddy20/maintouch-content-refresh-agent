import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LimitFunction } from "p-limit";
import { composeSystemPrompt, getCliTimeout, getCliLimiter } from "./cli.js";
import { CodexCliEngine, DEFAULT_ANSWER_ENGINE_SYSTEM } from "./engines.js";
import { excerpt } from "./json.js";
import { addUsage, errorMessage, LlmCallError, zeroUsage, type CallIdentity } from "./ledger.js";
import { LocalCliProvider, cliFailureHint, type CliCompletion } from "./local-provider.js";
import { computeCostUsd, estimateTokens } from "./pricing.js";
import { CliCancelledError, cliCommand, cliEnvironment, nodeSpawner, runLimited, withTempDir, type Spawner } from "./subprocess.js";
import type { AnswerEngine, GenerateTextOptions, LedgerSink, LlmCallMeta, LlmProvider, LlmUsage, LocalProviderName } from "./types.js";

export interface SubscriptionCliOptions {
  command?: string;
  timeoutMs?: number;
  model?: string;
  spawner?: Spawner;
  limiter?: LimitFunction;
  ledger?: LedgerSink;
}

function fullPrompt(opts: GenerateTextOptions): string {
  return [composeSystemPrompt(opts), opts.prompt].filter(Boolean).join("\n\n");
}

export class CodexProvider extends LocalCliProvider {
  private readonly runner: CodexCliEngine;
  private readonly limiter: LimitFunction;
  private readonly model?: string;

  constructor(opts: SubscriptionCliOptions = {}) {
    super("codex", opts.ledger);
    this.model = opts.model ?? (process.env.CODEX_CLI_MODEL?.trim() || undefined);
    this.limiter = opts.limiter ?? getCliLimiter(true);
    this.runner = new CodexCliEngine({
      ...opts, slot: "engine_a", persona: "Codex", fallback: null, json: true,
      timeoutMs: opts.timeoutMs ?? getCliTimeout(true),
      // The worker may install or reauthenticate the CLI without restarting. Let spawn check each call.
      isInstalled: () => true,
    });
  }

  protected identity(): CallIdentity {
    return { provider: this.name, engine: this.model ? `codex-cli:${this.model}` : "codex-cli", model: this.model ?? "unknown" };
  }

  protected complete(opts: GenerateTextOptions): Promise<CliCompletion> {
    return runLimited(this.limiter, opts.signal, async () => {
      const r = await this.runner.answer(fullPrompt(opts), opts.meta, opts.signal);
      return { text: r.answer, engine: r.engine, model: r.model, usage: r.usage };
    });
  }
}

const tokenCount = z.number().nonnegative().int().optional();
const geminiEnvelope = z.object({
  response: z.string().optional(),
  error: z.object({ message: z.string().optional(), code: z.union([z.string(), z.number()]).optional() }).optional(),
  stats: z.object({
    models: z.record(z.string(), z.object({
      tokens: z.object({
        input: tokenCount, prompt: tokenCount, candidates: tokenCount, thoughts: tokenCount, cached: tokenCount,
      }).optional(),
    })).optional(),
  }).optional(),
});

type GeminiEnvelope = z.infer<typeof geminiEnvelope>;

function geminiUsage(envelope: GeminiEnvelope, fallbackModel: string | undefined, prompt: string, latencyMs: number) {
  const entries = Object.entries(envelope.stats?.models ?? {});
  // The CLI can route one prompt to several models. Preserve their identities and account per model.
  const model = entries.map(([id]) => id).join(",") || fallbackModel || "unknown";
  let usage: LlmUsage = { ...zeroUsage(latencyMs), costIsEstimate: true };
  let hasTokens = false;
  for (const [id, metrics] of entries) {
    const t = metrics.tokens;
    if (!t || !Object.values(t).some(n => n !== undefined)) continue;
    hasTokens = true;
    const cacheReadTokens = t.cached ?? 0;
    const tokens = {
      inputTokens: t.input ?? Math.max(0, (t.prompt ?? 0) - cacheReadTokens), outputTokens: (t.candidates ?? 0) + (t.thoughts ?? 0),
      cacheReadTokens, cacheWriteTokens: 0,
    };
    usage = addUsage(usage, { ...tokens, costUsd: computeCostUsd(id, tokens), costIsEstimate: true, latencyMs: 0 });
  }
  if (!hasTokens && envelope.response) {
    const tokens = { inputTokens: estimateTokens(prompt), outputTokens: estimateTokens(envelope.response), cacheReadTokens: 0, cacheWriteTokens: 0 };
    usage = { ...tokens, costUsd: computeCostUsd(model === "unknown" ? "gemini" : model, tokens), costIsEstimate: true, latencyMs };
  }
  return { model, usage };
}

export class GeminiProvider extends LocalCliProvider {
  private readonly command: string;
  private readonly model?: string;
  private readonly spawner: Spawner;
  private readonly limiter: LimitFunction;
  private readonly timeoutMs: number;

  constructor(opts: SubscriptionCliOptions = {}) {
    super("gemini", opts.ledger);
    this.command = cliCommand("gemini", opts.command ?? process.env.GEMINI_CLI_BIN);
    this.model = opts.model ?? (process.env.GEMINI_CLI_MODEL?.trim() || undefined);
    this.timeoutMs = opts.timeoutMs ?? getCliTimeout(true);
    this.spawner = opts.spawner ?? nodeSpawner;
    this.limiter = opts.limiter ?? getCliLimiter(true);
  }

  protected identity(): CallIdentity {
    return { provider: this.name, engine: this.model ? `gemini-cli:${this.model}` : "gemini-cli", model: this.model ?? "unknown" };
  }

  protected complete(opts: GenerateTextOptions): Promise<CliCompletion> {
    const prompt = fullPrompt(opts);
    return runLimited(this.limiter, opts.signal, () => withTempDir("maintouch-gemini-", async cwd => {
      const cfg = join(cwd, ".gemini");
      await mkdir(cfg);
      const policy = join(cfg, "no-tools.toml");
      const maxOutputTokens = opts.maxTokens;
      const modelConfigs = maxOutputTokens && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? {
        customOverrides: [{ match: { model: this.model ?? "chat-base" }, modelConfig: { generateContentConfig: { maxOutputTokens } } }],
      } : undefined;
      await Promise.all([
        writeFile(policy, '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n', { mode: 0o600 }),
        writeFile(join(cfg, "settings.json"), JSON.stringify({
          tools: { core: [] }, hooksConfig: { enabled: false }, skills: { enabled: false },
          context: { includeDirectoryTree: false, memoryBoundaryMarkers: [], loadMemoryFromIncludeDirectories: false },
          experimental: { autoMemory: false }, model: { maxSessionTurns: 1 }, modelConfigs,
        }), { mode: 0o600 }),
      ]);
      const args = ["--output-format", "json", "--skip-trust", "--policy", policy,
        "--extensions", "none", "--allowed-mcp-server-names", "maintouch-no-mcp",
        "--prompt", "Answer the request supplied on stdin. Use only the supplied information."];
      if (this.model) args.push("--model", this.model);
      let result;
      try {
        // The CLI reads workspace settings before parsing --skip-trust. This directory was just
        // created by our worker; set session trust early so its no-tools and output limits apply.
        result = await this.spawner({
          command: this.command, cwd, args, stdin: prompt, env: { ...cliEnvironment(), GEMINI_CLI_TRUST_WORKSPACE: "true" },
          timeoutMs: this.timeoutMs, signal: opts.signal,
        });
      } catch (err) {
        const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT";
        throw new LlmCallError(missing ? "Gemini CLI is missing. Install it on the worker or set GEMINI_CLI_BIN." : `Gemini CLI process failed: ${errorMessage(err)}`, {
          ...this.identity(), kind: err instanceof CliCancelledError || opts.signal?.aborted ? "cancelled" : "process", usage: zeroUsage(), cause: err,
        });
      }
      const details = { ...this.identity(), usage: zeroUsage(result.durationMs) };
      if (result.timedOut) throw new LlmCallError(`Gemini CLI timed out after ${this.timeoutMs} ms`, { ...details, kind: "timeout" });
      let envelope: GeminiEnvelope;
      try {
        envelope = geminiEnvelope.parse(JSON.parse(result.stdout));
      } catch {
        const hint = cliFailureHint("gemini", result.stderr + result.stdout);
        const message = result.exitCode === 0 ? "Gemini CLI returned invalid JSON." : `Gemini CLI exited with code ${result.exitCode}. ${excerpt(result.stderr, 300)}`;
        throw new LlmCallError(hint?.message ?? message, { ...details, kind: hint?.kind ?? (result.exitCode === 0 ? "parse" : "process") });
      }
      const { model, usage } = geminiUsage(envelope, this.model, prompt, result.durationMs);
      const engine = model === "unknown" ? "gemini-cli" : `gemini-cli:${model}`;
      if (envelope.error || result.exitCode !== 0) {
        const detail = envelope.error?.message ?? result.stderr;
        const hint = cliFailureHint("gemini", detail);
        throw new LlmCallError(hint?.message ?? `Gemini CLI failed: ${excerpt(detail, 300) || result.exitCode}`, {
          provider: this.name, engine, model, usage, kind: hint?.kind ?? "cli_error",
        });
      }
      if (!envelope.response?.trim()) throw new LlmCallError("Gemini CLI returned an empty response", {
        provider: this.name, engine, model, usage, kind: "empty",
      });
      return { text: envelope.response, engine, model, usage };
    }));
  }
}

/** A user who selects one local CLI can also run answer-engine probes with that same login. */
export function subscriptionAnswerEngine(name: LocalProviderName, provider: LlmProvider): AnswerEngine {
  const family = { claude: "anthropic", codex: "openai", gemini: "google" } as const;
  return {
    slot: "engine_a", persona: `${name} answer engine`,
    async ask(prompt: string, meta: LlmCallMeta) {
      const r = await provider.generateText({ prompt, system: DEFAULT_ANSWER_ENGINE_SYSTEM, meta });
      return { answer: r.data.trim(), engine: r.engine, engineFamily: family[name], model: r.model, usage: r.usage };
    },
  };
}
