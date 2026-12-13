/**
 * USD-per-million-token price table used to cost LLM calls.
 *
 * Anthropic rows are list prices (5-minute cache writes cost 1.25x input). The OpenAI row is a rough
 * placeholder for the Codex CLI answer engine, whose real model/price is not reported; any cost derived
 * from it must be flagged `costIsEstimate: true`.
 */

export interface PriceRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

export interface ModelPricing extends PriceRates {
  /** Higher rates applied when the whole prompt (input + cache read + cache write) exceeds `thresholdTokens`. */
  longContext?: PriceRates & { thresholdTokens: number };
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const CACHE_WRITE_MULTIPLIER = 1.25;

/** Pricing key used for GPT-family models driven through the Codex CLI (price is an estimate). */
export const OPENAI_ESTIMATE_MODEL = "openai-codex-estimate";

/** Used when a model id matches nothing in the table. */
export const FALLBACK_PRICING_MODEL = "claude-sonnet-5-5";

function rates(input: number, output: number, cacheRead: number): PriceRates {
  return {
    inputPerMTok: input,
    outputPerMTok: output,
    cacheReadPerMTok: cacheRead,
    cacheWritePerMTok: input * CACHE_WRITE_MULTIPLIER,
  };
}

export const MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  "claude-opus-5-5": rates(4, 20, 0.2),
  "claude-sonnet-5-5": rates(2, 10, 0.1),
  "claude-haiku-5-5": {
    ...rates(0.1, 0.5, 0.01),
    longContext: { thresholdTokens: 100_000, ...rates(0.5, 2.5, 0.05) },
  },
  // Standard text pricing, https://ai.google.dev/gemini-api/docs/pricing. Other Gemini model IDs
  // use the matching Pro or Flash rates as a rough API-equivalent estimate.
  "gemini-3-flash-preview": rates(0.5, 3, 0.05),
  "gemini-3.1-pro-preview": {
    ...rates(2, 12, 0.2),
    longContext: { thresholdTokens: 200_000, ...rates(4, 18, 0.4) },
  },
  [OPENAI_ESTIMATE_MODEL]: rates(1.25, 10, 0.125),
};

export interface ResolvedPricing {
  /** Key into MODEL_PRICING that was used. */
  key: string;
  pricing: ModelPricing;
  /** True when the model id matched a table row exactly (after stripping a date suffix). */
  exact: boolean;
}

/**
 * Map a concrete model id or CLI alias to a price row.
 * Accepts "claude-sonnet-5-5", dated ids ("claude-sonnet-5-5-20261001"), CLI aliases ("sonnet"),
 * and GPT/Codex ids ("gpt-6.2-sol"). Unknown ids resolve to FALLBACK_PRICING_MODEL with exact=false.
 */
export function resolvePricing(model: string): ResolvedPricing {
  const id = model.trim().toLowerCase();
  const direct = MODEL_PRICING[id];
  if (direct) return { key: id, pricing: direct, exact: true };

  const undated = id.replace(/-\d{8}$/, "");
  const undatedRow = MODEL_PRICING[undated];
  if (undatedRow) return { key: undated, pricing: undatedRow, exact: true };

  if (id.startsWith("gemini")) {
    const key = id.includes("pro") ? "gemini-3.1-pro-preview" : "gemini-3-flash-preview";
    return { key, pricing: MODEL_PRICING[key]!, exact: false };
  }
  const family = id.includes("haiku")
    ? "claude-haiku-5-5"
    : id.includes("opus")
      ? "claude-opus-5-5"
      : id.includes("sonnet")
        ? "claude-sonnet-5-5"
        : /^(gpt|o\d|codex|openai|chatgpt)/.test(id)
          ? OPENAI_ESTIMATE_MODEL
          : FALLBACK_PRICING_MODEL;
  return { key: family, pricing: MODEL_PRICING[family]!, exact: false };
}

/** USD cost of a call; rounded to 1e-9 to avoid float noise in the ledger. */
export function computeCostUsd(model: string, tokens: TokenCounts): number {
  const { pricing } = resolvePricing(model);
  const promptTokens = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  const r: PriceRates =
    pricing.longContext && promptTokens > pricing.longContext.thresholdTokens ? pricing.longContext : pricing;
  const usd =
    (tokens.inputTokens * r.inputPerMTok +
      tokens.outputTokens * r.outputPerMTok +
      tokens.cacheReadTokens * r.cacheReadPerMTok +
      tokens.cacheWriteTokens * r.cacheWritePerMTok) /
    1_000_000;
  return Math.round(usd * 1e9) / 1e9;
}

/** Rough token estimate (~4 characters per token) for engines that do not report usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
