import { AnthropicProvider, resolveAnthropicModel } from "./anthropic.js";
import { CliProvider, CLI_TIER_MODELS, DEFAULT_CLI_CONCURRENCY, DEFAULT_CLI_TIMEOUT_MS, envPositiveInt } from "./cli.js";
import {
  AnthropicEngine,
  ClaudeCliEngine,
  CodexCliEngine,
  DEFAULT_AEO_CONCURRENCY,
  DEFAULT_CODEX_TIMEOUT_MS,
  isCommandOnPath,
} from "./engines.js";
import { errorMessage } from "./ledger.js";
import { MockAnswerEngine, MockProvider, isTestEnvironment } from "./mock.js";
import type { AnswerEngine, LedgerSink, LlmProvider } from "./types.js";

export type * from "./types.js";
export * from "./pricing.js";
export * from "./json.js";
export * from "./ledger.js";
export * from "./cli.js";
export * from "./anthropic.js";
export * from "./engines.js";
export * from "./mock.js";

export type ProviderName = LlmProvider["name"];

export interface ProviderSelection {
  provider: ProviderName;
  reason: string;
}

export interface CreateLlmProviderOptions {
  ledger?: LedgerSink;
  /** Soft preference; LLM_PROVIDER overrides it, and "anthropic" needs ANTHROPIC_API_KEY. */
  prefer?: "anthropic" | "cli";
}

export const ENGINE_A_PERSONA = "claude-sonnet answer engine";
export const ENGINE_B_PERSONA = "gpt answer engine";

/**
 * Precedence: LLM_PROVIDER (anthropic | cli | mock; mock only in tests) > `prefer` >
 * ANTHROPIC_API_KEY present → anthropic, else cli.
 */
export function selectProvider(
  opts: Pick<CreateLlmProviderOptions, "prefer"> = {},
  env: NodeJS.ProcessEnv = process.env,
): ProviderSelection {
  const forced = env.LLM_PROVIDER?.trim().toLowerCase();
  if (forced) {
    if (forced === "mock") {
      if (!isTestEnvironment(env)) {
        throw new Error("LLM_PROVIDER=mock is test-only; unset it or use LLM_PROVIDER=cli / anthropic for live runs");
      }
      return { provider: "mock", reason: "LLM_PROVIDER=mock (test environment)" };
    }
    if (forced === "cli") return { provider: "cli", reason: "LLM_PROVIDER=cli" };
    if (forced === "anthropic") return { provider: "anthropic", reason: "LLM_PROVIDER=anthropic" };
    throw new Error(`Unknown LLM_PROVIDER "${env.LLM_PROVIDER}" (expected anthropic | cli | mock)`);
  }
  const hasKey = Boolean(env.ANTHROPIC_API_KEY?.trim());
  if (opts.prefer === "cli") return { provider: "cli", reason: "prefer=cli" };
  if (opts.prefer === "anthropic") {
    return hasKey
      ? { provider: "anthropic", reason: "prefer=anthropic and ANTHROPIC_API_KEY is set" }
      : { provider: "cli", reason: "prefer=anthropic but ANTHROPIC_API_KEY is not set" };
  }
  return hasKey
    ? { provider: "anthropic", reason: "ANTHROPIC_API_KEY is set" }
    : { provider: "cli", reason: "ANTHROPIC_API_KEY is not set" };
}

export function createLlmProvider(opts: CreateLlmProviderOptions = {}): LlmProvider {
  const { provider } = selectProvider(opts);
  const ledger = opts.ledger ? { ledger: opts.ledger } : {};
  switch (provider) {
    case "anthropic":
      return new AnthropicProvider(ledger);
    case "cli":
      return new CliProvider(ledger);
    case "mock":
      return new MockProvider(ledger);
  }
}

/**
 * AEO answer engines: engine_a = Claude Sonnet; engine_b = GPT via `codex exec`, falling back to Claude
 * Haiku when codex fails or is missing. SDK-backed Claude engines when the provider selection is anthropic.
 */
export function createAnswerEngines(opts: { ledger?: LedgerSink } = {}): AnswerEngine[] {
  const { provider } = selectProvider();
  const ledger = opts.ledger ? { ledger: opts.ledger } : {};
  const a = { slot: "engine_a", persona: ENGINE_A_PERSONA, ...ledger };
  const b = { slot: "engine_b", persona: ENGINE_B_PERSONA, ...ledger };
  switch (provider) {
    case "anthropic":
      return [
        new AnthropicEngine({ ...a, model: "sonnet" }),
        new CodexCliEngine({ ...b, fallback: new AnthropicEngine({ slot: b.slot, persona: b.persona, model: "haiku" }) }),
      ];
    case "cli":
      return [
        new ClaudeCliEngine({ ...a, model: "sonnet" }),
        new CodexCliEngine({ ...b, fallback: new ClaudeCliEngine({ slot: b.slot, persona: b.persona, model: "haiku" }) }),
      ];
    case "mock":
      return [
        new MockAnswerEngine({ ...a, answer: "Mock answer from engine_a." }),
        new MockAnswerEngine({ ...b, answer: "Mock answer from engine_b." }),
      ];
  }
}

/** Human-readable summary of what createLlmProvider/createAnswerEngines will use (never throws). */
export function describeProviderSelection(
  opts: Pick<CreateLlmProviderOptions, "prefer"> = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  let sel: ProviderSelection;
  try {
    sel = selectProvider(opts, env);
  } catch (err) {
    return `invalid LLM configuration: ${errorMessage(err)}`;
  }
  const codexCmd = env.CODEX_CLI_BIN ?? "codex";
  const codexNote = isCommandOnPath(codexCmd, env) ? "" : ` [${codexCmd} not found on PATH: fallback only]`;
  const aeo = `AEO concurrency ${envPositiveInt("AEO_CONCURRENCY", DEFAULT_AEO_CONCURRENCY, env)}, codex timeout ${
    envPositiveInt("AEO_CODEX_TIMEOUT_MS", DEFAULT_CODEX_TIMEOUT_MS, env) / 1000
  }s`;
  switch (sel.provider) {
    case "anthropic": {
      const m = (t: "fast" | "standard" | "strong") => resolveAnthropicModel(t, env);
      return (
        `LLM provider: anthropic (SDK; fast=${m("fast")}, standard=${m("standard")}, strong=${m("strong")}; effort=medium) ` +
        `because ${sel.reason}. Answer engines: engine_a=anthropic-sdk:${m("standard")}, ` +
        `engine_b=codex-cli${codexNote} with fallback anthropic-sdk:${m("fast")}; ${aeo}.`
      );
    }
    case "cli":
      return (
        `LLM provider: cli (claude -p; fast=${CLI_TIER_MODELS.fast}, standard=${CLI_TIER_MODELS.standard}, ` +
        `strong=${CLI_TIER_MODELS.strong}; concurrency ${envPositiveInt("LLM_CLI_CONCURRENCY", DEFAULT_CLI_CONCURRENCY, env)}, ` +
        `timeout ${envPositiveInt("LLM_CLI_TIMEOUT_MS", DEFAULT_CLI_TIMEOUT_MS, env) / 1000}s) because ${sel.reason}. ` +
        `Answer engines: engine_a=claude-cli:sonnet, engine_b=codex-cli${codexNote} with fallback claude-cli:haiku; ${aeo}.`
      );
    case "mock":
      return `LLM provider: mock (deterministic, test-only) because ${sel.reason}. Answer engines: mock.`;
  }
}
