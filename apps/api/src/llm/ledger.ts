import { DailyCallLimitError, reserveCall } from "./call-limit.js";
import type { Db } from "../db/client.js";
import { llmCostLedger } from "../db/schema.js";
import type { LedgerEntry, LedgerSink, LlmCallMeta, LlmUsage } from "./types.js";

export type LlmErrorKind =
  | "refusal"
  | "max_tokens"
  | "validation"
  | "cancelled"
  | "timeout"
  | "process"
  | "cli_error"
  | "parse"
  | "empty"
  | "rate_limited"
  | "auth"
  | "bad_request"
  | "connection"
  | "server"
  | "api";

export interface LlmCallErrorDetails {
  kind: LlmErrorKind;
  provider: string;
  engine: string;
  model: string;
  /** Tokens/cost already spent before the failure (recorded in the ledger). */
  usage: LlmUsage;
  rawText?: string;
  cause?: unknown;
}

/** Failure of an LLM call that knows what it cost, so the ledger can record partial spend. */
export class LlmCallError extends Error {
  override readonly name = "LlmCallError";
  readonly kind: LlmErrorKind;
  readonly provider: string;
  readonly engine: string;
  readonly model: string;
  usage: LlmUsage;
  readonly rawText?: string;

  constructor(message: string, details: LlmCallErrorDetails) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.kind = details.kind;
    this.provider = details.provider;
    this.engine = details.engine;
    this.model = details.model;
    this.usage = details.usage;
    if (details.rawText !== undefined) this.rawText = details.rawText;
  }
}

export function zeroUsage(latencyMs = 0): LlmUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    costIsEstimate: false,
    latencyMs,
  };
}

export function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: Math.round((a.costUsd + b.costUsd) * 1e9) / 1e9,
    costIsEstimate: a.costIsEstimate || b.costIsEstimate,
    latencyMs: a.latencyMs + b.latencyMs,
  };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Record an entry without letting a ledger failure mask the LLM outcome. Ledger write errors are
 * reported loudly on stderr rather than thrown, so a DB hiccup never discards a paid-for result.
 */
export async function recordSafely(sink: LedgerSink | undefined, entry: LedgerEntry): Promise<void> {
  if (!sink) return;
  try {
    await sink.record(entry);
  } catch (err) {
    console.error(
      `[llm-ledger] failed to record ${entry.success ? "successful" : "failed"} ${entry.meta.purpose} call ` +
        `(${entry.engine}, $${entry.usage.costUsd.toFixed(6)}): ${errorMessage(err)}`,
    );
  }
}

export interface CallIdentity {
  provider: string;
  engine: string;
  model: string;
}

/**
 * Run `fn`, record one ledger row for its outcome, and return/rethrow. Failures are recorded with
 * whatever usage the LlmCallError carries (else zero tokens + elapsed latency) and then rethrown.
 */
export async function trackCall<R>(
  sink: LedgerSink | undefined,
  meta: LlmCallMeta,
  failureIdentity: CallIdentity,
  fn: () => Promise<R>,
  describe: (result: R) => CallIdentity & { usage: LlmUsage },
): Promise<R> {
  await sink?.reserve?.(meta);
  const started = performance.now();
  let result: R;
  try {
    result = await fn();
  } catch (err) {
    // A denied fallback has no second ledger entry. The original failure is already recorded.
    if (err instanceof DailyCallLimitError && !err.usage) throw err;
    const known = err instanceof LlmCallError ? err : undefined;
    await recordSafely(sink, {
      meta,
      provider: known?.provider ?? failureIdentity.provider,
      engine: known?.engine ?? failureIdentity.engine,
      model: known?.model ?? failureIdentity.model,
      usage: known?.usage ?? (err instanceof DailyCallLimitError ? err.usage : undefined) ?? zeroUsage(Math.round(performance.now() - started)),
      success: false,
      error: errorMessage(err),
    });
    throw err;
  }
  const d = describe(result);
  await recordSafely(sink, { meta, provider: d.provider, engine: d.engine, model: d.model, usage: d.usage, success: true });
  return result;
}

/** Repairs share a ledger entry with the original call, but each needs a separate slot. */
export async function reserveRepair(sink: LedgerSink | undefined, meta: LlmCallMeta, usage: LlmUsage) {
  try {
    await sink?.reserve?.(meta);
  } catch (err) {
    if (err instanceof DailyCallLimitError) err.usage = usage;
    throw err;
  }
}

/** In-memory sink for tests and smoke runs. */
export class MemoryLedgerSink implements LedgerSink {
  readonly entries: LedgerEntry[] = [];

  async record(entry: LedgerEntry): Promise<void> {
    this.entries.push(entry);
  }

  totalCostUsd(): number {
    return Math.round(this.entries.reduce((sum, e) => sum + e.usage.costUsd, 0) * 1e9) / 1e9;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

const MAX_ERROR_CHARS = 4000;

/** Persists every entry to `llm_cost_ledger`. */
export class DbLedgerSink implements LedgerSink {
  constructor(private readonly db: Db) {}

  async reserve(meta: LlmCallMeta) {
    if (meta.workspaceId) await reserveCall(this.db, meta.workspaceId);
  }

  async record(entry: LedgerEntry): Promise<void> {
    const { meta, usage } = entry;
    await this.db.insert(llmCostLedger).values({
      workspaceId: meta.workspaceId ?? null,
      refreshRunId: meta.refreshRunId ?? null,
      runStepId: meta.runStepId ?? null,
      aeoProbeRunId: meta.aeoProbeRunId ?? null,
      purpose: meta.purpose,
      provider: entry.provider,
      engine: entry.engine,
      model: entry.model,
      inputTokens: Math.round(usage.inputTokens),
      outputTokens: Math.round(usage.outputTokens),
      cacheReadTokens: Math.round(usage.cacheReadTokens),
      cacheWriteTokens: Math.round(usage.cacheWriteTokens),
      costUsd: usage.costUsd,
      costIsEstimate: usage.costIsEstimate,
      latencyMs: Math.round(usage.latencyMs),
      success: entry.success,
      error: entry.error === undefined ? null : entry.error.slice(0, MAX_ERROR_CHARS),
    });
  }
}
