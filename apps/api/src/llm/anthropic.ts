import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { ZodType } from "zod";
import { describeLlmResult } from "./cli.js";
import { excerpt, parseStructuredText, repairInstruction, structuredOutputInstruction } from "./json.js";
import { LlmCallError, addUsage, errorMessage, reserveRepair, trackCall, zeroUsage, type CallIdentity, type LlmErrorKind } from "./ledger.js";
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

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const ANTHROPIC_DEFAULT_MODELS: Readonly<Record<ModelTier, string>> = {
  fast: "claude-haiku-5-5",
  standard: "claude-sonnet-5-5",
  strong: "claude-opus-5-5",
};

const TIER_ENV: Readonly<Record<ModelTier, string>> = {
  fast: "LLM_MODEL_FAST",
  standard: "LLM_MODEL_STANDARD",
  strong: "LLM_MODEL_STRONG",
};

/** Concrete model for a tier, honouring LLM_MODEL_FAST / LLM_MODEL_STANDARD / LLM_MODEL_STRONG. */
export function resolveAnthropicModel(tier: ModelTier = "standard", env: NodeJS.ProcessEnv = process.env): string {
  return env[TIER_ENV[tier]]?.trim() || ANTHROPIC_DEFAULT_MODELS[tier];
}

/** Adaptive thinking counts against max_tokens, so leave generous headroom. */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_000;

/** The slice of the SDK client the provider uses (injectable for tests). */
export type AnthropicClient = Pick<Anthropic, "messages">;

export function anthropicEngineName(model: string): string {
  return `anthropic-sdk:${model}`;
}

/**
 * `system` then `cachedContext` as text blocks, with the cache breakpoint on the last (stable) block so
 * both are served from the prompt cache on subsequent calls.
 */
export function buildSystemBlocks(system?: string, cachedContext?: string): Anthropic.TextBlockParam[] | undefined {
  const blocks: Anthropic.TextBlockParam[] = [];
  if (system?.trim()) blocks.push({ type: "text", text: system });
  if (cachedContext?.trim()) blocks.push({ type: "text", text: cachedContext });
  const last = blocks.at(-1);
  if (!last) return undefined;
  blocks[blocks.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
  return blocks;
}

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function classifySdkError(err: unknown): { kind: LlmErrorKind; label: string } | null {
  if (err instanceof Anthropic.APIUserAbortError) return { kind: "cancelled", label: "request cancelled" };
  if (err instanceof Anthropic.RateLimitError) return { kind: "rate_limited", label: "rate limited" };
  if (err instanceof Anthropic.AuthenticationError) return { kind: "auth", label: "authentication failed" };
  if (err instanceof Anthropic.PermissionDeniedError) return { kind: "auth", label: "permission denied" };
  if (err instanceof Anthropic.BadRequestError) return { kind: "bad_request", label: "bad request" };
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: "timeout", label: "request timed out" };
  if (err instanceof Anthropic.APIConnectionError) return { kind: "connection", label: "connection error" };
  if (err instanceof Anthropic.InternalServerError) return { kind: "server", label: "server error" };
  if (err instanceof Anthropic.APIError) return { kind: "api", label: "API error" };
  return null;
}

function toLlmError(err: unknown, identity: CallIdentity, usage: LlmUsage): unknown {
  if (err instanceof LlmCallError) return err;
  const c = classifySdkError(err);
  if (!c) return err;
  const status = err instanceof Anthropic.APIError && err.status !== undefined ? ` (${err.status})` : "";
  return new LlmCallError(`Anthropic ${c.label}${status}: ${errorMessage(err)}`, {
    kind: c.kind,
    ...identity,
    usage,
    cause: err,
  });
}

/** Wraps zodOutputFormat so a parse/validation failure yields `parsed_output: null` instead of a throw that loses usage. */
function nonThrowingZodFormat<T>(schema: ZodType<T>) {
  const base = zodOutputFormat(schema);
  return {
    ...base,
    parse: (content: string): T | null => {
      try {
        return base.parse(content);
      } catch {
        return null;
      }
    },
  };
}

export interface AnthropicProviderOptions {
  client?: AnthropicClient;
  /** Defaults to the SDK's own credential resolution (ANTHROPIC_API_KEY, ...). */
  apiKey?: string;
  ledger?: LedgerSink;
  models?: Partial<Record<ModelTier, string>>;
  defaultMaxTokens?: number;
  effort?: AnthropicEffort;
  /** SDK-level retries for 429/5xx/connection errors (default 3). */
  maxRetries?: number;
}

/**
 * Production provider on `@anthropic-ai/sdk`. Thinking is left at each model's default (adaptive) and
 * depth is set with `output_config.effort`; no sampling params, no prefill, no tools.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  private clientInstance: AnthropicClient | undefined;
  private readonly opts: AnthropicProviderOptions;
  private readonly ledger: LedgerSink | undefined;
  private readonly effort: AnthropicEffort;
  private readonly defaultMaxTokens: number;

  constructor(opts: AnthropicProviderOptions = {}) {
    this.opts = opts;
    this.clientInstance = opts.client;
    this.ledger = opts.ledger;
    this.effort = opts.effort ?? "medium";
    this.defaultMaxTokens = opts.defaultMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  }

  /** Created lazily so constructing the provider never fails on missing credentials. */
  private get client(): AnthropicClient {
    this.clientInstance ??= new Anthropic({
      ...(this.opts.apiKey ? { apiKey: this.opts.apiKey } : {}),
      maxRetries: this.opts.maxRetries ?? 3,
    });
    return this.clientInstance;
  }

  modelFor(tier: ModelTier = "standard"): string {
    return this.opts.models?.[tier] ?? resolveAnthropicModel(tier);
  }

  private identity(model: string): CallIdentity {
    return { provider: "anthropic", engine: anthropicEngineName(model), model };
  }

  private params(
    opts: GenerateTextOptions,
    model: string,
    messages: Anthropic.MessageParam[],
  ): Anthropic.MessageCreateParamsNonStreaming {
    const system = buildSystemBlocks(opts.system, opts.cachedContext);
    return {
      model,
      max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      ...(system ? { system } : {}),
      messages,
      output_config: { effort: this.effort },
    };
  }

  private usageOf(msg: Anthropic.Message, latencyMs: number): LlmUsage {
    const tokens = {
      inputTokens: msg.usage.input_tokens,
      outputTokens: msg.usage.output_tokens,
      cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
    };
    // Exact token counts x list price: the API does not report cost, so per the LlmUsage contract this is an estimate.
    return { ...tokens, costUsd: computeCostUsd(msg.model, tokens), costIsEstimate: true, latencyMs };
  }

  /** Refusals and truncation must be detected before content is read. */
  private assertUsableStop(msg: Anthropic.Message, usage: LlmUsage): void {
    const identity = this.identity(msg.model);
    if (msg.stop_reason === "refusal") {
      const d = msg.stop_details;
      throw new LlmCallError(
        `model refused (category=${d?.category ?? "unspecified"})${d?.explanation ? `: ${d.explanation}` : ""}`,
        { kind: "refusal", ...identity, usage, rawText: textOf(msg.content) },
      );
    }
    if (msg.stop_reason === "max_tokens" || msg.stop_reason === "model_context_window_exceeded") {
      throw new LlmCallError(
        `response truncated (stop_reason=${msg.stop_reason}); raise maxTokens`,
        { kind: "max_tokens", ...identity, usage, rawText: textOf(msg.content) },
      );
    }
  }

  generateText(opts: GenerateTextOptions): Promise<LlmResult<string>> {
    const model = this.modelFor(opts.tier);
    return trackCall(
      this.ledger,
      opts.meta,
      this.identity(model),
      async (): Promise<LlmResult<string>> => {
        const started = performance.now();
        let msg: Anthropic.Message;
        try {
          msg = await this.client.messages.create(this.params(opts, model, [{ role: "user", content: opts.prompt }]), { signal: opts.signal });
        } catch (err) {
          throw toLlmError(err, this.identity(model), zeroUsage(Math.round(performance.now() - started)));
        }
        const usage = this.usageOf(msg, Math.round(performance.now() - started));
        this.assertUsableStop(msg, usage);
        const text = textOf(msg.content);
        if (!text.trim()) {
          throw new LlmCallError("model returned no text", { kind: "empty", ...this.identity(msg.model), usage });
        }
        return {
          data: text,
          rawText: text,
          provider: "anthropic",
          engine: anthropicEngineName(msg.model),
          model: msg.model,
          usage,
        };
      },
      describeLlmResult,
    );
  }

  /**
   * Native structured outputs (`messages.parse` + `zodOutputFormat`). When the format path is unavailable
   * (schema not convertible, or a 400 for it) the request is re-run in text mode with the JSON Schema in the
   * prompt. Output that fails validation in either mode goes through extractJson + Zod, then up to
   * `maxRepairs` repair turns quoting the Zod error.
   */
  generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
    const model = this.modelFor(opts.tier);
    const maxRepairs = Math.max(0, opts.maxRepairs ?? 1);
    const textModeMessages = (): Anthropic.MessageParam[] => [
      { role: "user", content: `${opts.prompt}\n\n${structuredOutputInstruction(opts.schemaName, opts.schema)}` },
    ];

    return trackCall(
      this.ledger,
      opts.meta,
      this.identity(model),
      async (): Promise<LlmResult<T>> => {
        let format: ReturnType<typeof nonThrowingZodFormat<T>> | null;
        try {
          format = nonThrowingZodFormat(opts.schema);
        } catch {
          format = null; // schema not representable for native structured outputs
        }
        let messages: Anthropic.MessageParam[] = format ? [{ role: "user", content: opts.prompt }] : textModeMessages();
        let usage = zeroUsage();
        let repairsLeft = maxRepairs;

        for (let attempt = 0; ; attempt++) {
          if (attempt > 0) await reserveRepair(this.ledger, opts.meta, usage);
          const started = performance.now();
          let msg: Anthropic.Message;
          let native: T | null = null;
          try {
            if (format) {
              const parsed = await this.client.messages.parse({
                ...this.params(opts, model, messages),
                output_config: { effort: this.effort, format },
              }, { signal: opts.signal });
              msg = parsed;
              native = parsed.parsed_output;
            } else {
              msg = await this.client.messages.create(this.params(opts, model, messages), { signal: opts.signal });
            }
          } catch (err) {
            if (format && err instanceof Anthropic.BadRequestError) {
              // The format path was rejected (e.g. unsupported schema feature): retry once in text mode.
              format = null;
              messages = textModeMessages();
              continue;
            }
            throw toLlmError(err, this.identity(model), addUsage(usage, zeroUsage(Math.round(performance.now() - started))));
          }

          usage = addUsage(usage, this.usageOf(msg, Math.round(performance.now() - started)));
          this.assertUsableStop(msg, usage);
          const text = textOf(msg.content);
          const result = (data: T): LlmResult<T> => ({
            data,
            rawText: text,
            provider: "anthropic",
            engine: anthropicEngineName(msg.model),
            model: msg.model,
            usage,
          });

          if (native !== null) return result(native);
          const parsed = parseStructuredText(text, opts.schema);
          if (parsed.ok) return result(parsed.data);

          if (repairsLeft <= 0) {
            throw new LlmCallError(
              `${opts.schemaName}: output failed validation after ${maxRepairs + 1} attempt(s): ${excerpt(parsed.error, 1000)}`,
              { kind: "validation", ...this.identity(msg.model), usage, rawText: text },
            );
          }
          repairsLeft--;
          messages = [
            ...messages,
            { role: "assistant", content: msg.content },
            { role: "user", content: repairInstruction(opts.schemaName, parsed.error) },
          ];
        }
      },
      describeLlmResult,
    );
  }
}

