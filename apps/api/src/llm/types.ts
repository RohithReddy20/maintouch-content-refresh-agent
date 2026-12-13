import type { ZodType } from "zod";

/** Abstract model tiers; each provider maps them to concrete models. */
export type ModelTier = "fast" | "standard" | "strong";

export type LocalProviderName = "claude" | "codex" | "gemini";
export type ProviderName = "anthropic" | "cli" | LocalProviderName | "mock";

/** Where a call's cost should be attributed in llm_cost_ledger. */
export interface LlmCallMeta {
  purpose:
    | "brand_fact_extract"
    | "brand_profile_synthesis"
    | "aeo_prompt_generation"
    | "aeo_probe"
    | "aeo_competitor_extract"
    | "draft_hunks"
    | "repair_hunks"
    | "verify_claims"
    | "judge"
    | "other";
  workspaceId?: string | null;
  refreshRunId?: string | null;
  runStepId?: string | null;
  aeoProbeRunId?: string | null;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** True when cost is computed from a price table / token estimate rather than reported by the provider. */
  costIsEstimate: boolean;
  latencyMs: number;
}

export interface LlmResult<T> {
  data: T;
  rawText: string;
  provider: ProviderName;
  /** Exact engine string, e.g. "anthropic-sdk:claude-sonnet-5-5", "claude-cli:sonnet", "codex-cli:gpt-5.5". */
  engine: string;
  /** Concrete model id actually used (as reported by the provider where possible). */
  model: string;
  usage: LlmUsage;
}

export interface GenerateTextOptions {
  /** Stable instructions; cached when the provider supports prompt caching. */
  system?: string;
  /**
   * Optional large, stable context block (e.g. Brand Profile + Fact Store) placed after `system`
   * and before `prompt` so it can be prompt-cached across calls.
   */
  cachedContext?: string;
  prompt: string;
  signal?: AbortSignal;
  tier?: ModelTier;
  maxTokens?: number;
  meta: LlmCallMeta;
}

export interface GenerateStructuredOptions<T> extends GenerateTextOptions {
  schema: ZodType<T>;
  /** Short identifier used in prompts/logs, e.g. "DraftOutput". */
  schemaName: string;
  /** Validation-repair attempts after the first try (default 1). */
  maxRepairs?: number;
}

export interface LlmProvider {
  readonly name: ProviderName;
  generateText(opts: GenerateTextOptions): Promise<LlmResult<string>>;
  generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>>;
}

/** Ledger entry emitted for every LLM call (success or failure). */
export interface LedgerEntry {
  meta: LlmCallMeta;
  provider: string;
  engine: string;
  model: string;
  usage: LlmUsage;
  success: boolean;
  error?: string;
}

export interface LedgerSink {
  /** Reserve before every application-level request, including repairs and fallback. */
  reserve?(meta: LlmCallMeta): Promise<void>;
  record(entry: LedgerEntry): Promise<void>;
}

/** A plain-text answer engine used for AEO probing (no structured output). */
export interface AnswerEngine {
  /** Logical slot id, e.g. "engine_a" / "engine_b". */
  readonly slot: string;
  /** Human-readable persona label persisted on probe rows. */
  readonly persona: string;
  ask(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult>;
}

export interface AnswerEngineResult {
  answer: string;
  /** Exact engine actually used (includes fallback info), e.g. "codex-cli:gpt-5.5". */
  engine: string;
  engineFamily: "anthropic" | "openai" | "google" | "mock";
  model: string;
  usage: LlmUsage;
  /** Set when the primary engine failed and a fallback answered instead. */
  fallbackFrom?: string;
}
