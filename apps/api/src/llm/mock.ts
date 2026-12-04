import { parseStructuredText, formatZodError } from "./json.js";
import { LlmCallError, trackCall, zeroUsage } from "./ledger.js";
import type {
  AnswerEngine,
  AnswerEngineResult,
  GenerateStructuredOptions,
  GenerateTextOptions,
  LedgerSink,
  LlmCallMeta,
  LlmProvider,
  LlmResult,
  ModelTier,
} from "./types.js";

export function isTestEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" || Boolean(env.VITEST);
}

/** Mocks must never serve a live run (spec §2.8): refuse unless NODE_ENV=test or under vitest. */
export function assertTestEnvironment(component: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!isTestEnvironment(env)) {
    throw new Error(
      `${component} is test-only (requires NODE_ENV=test or VITEST). Live runs must use AnthropicProvider or CliProvider.`,
    );
  }
}

export interface MockCall {
  kind: "text" | "structured";
  purpose: LlmCallMeta["purpose"];
  schemaName?: string;
  tier: ModelTier;
  system?: string;
  cachedContext?: string;
  prompt: string;
  meta: LlmCallMeta;
}

/** Return `undefined` to fall through to the canned `responses` map. */
export type MockResponder = (call: MockCall) => unknown;

export interface MockProviderOptions {
  /**
   * Canned responses keyed by schemaName, then purpose, then "*". Values may be objects (validated against
   * the schema) or strings (parsed with extractJson for structured calls).
   */
  responses?: Record<string, unknown>;
  responder?: MockResponder;
  ledger?: LedgerSink;
}

export const MOCK_ENGINE = "mock";

/** Deterministic, zero-cost provider for unit tests. */
export class MockProvider implements LlmProvider {
  readonly name = "mock" as const;
  readonly calls: MockCall[] = [];
  private readonly responses: Record<string, unknown>;
  private readonly responder: MockResponder | undefined;
  private readonly ledger: LedgerSink | undefined;

  constructor(opts: MockProviderOptions = {}) {
    assertTestEnvironment("MockProvider");
    this.responses = opts.responses ?? {};
    this.responder = opts.responder;
    this.ledger = opts.ledger;
  }

  private async resolve(call: MockCall): Promise<unknown> {
    if (this.responder) {
      const value: unknown = await this.responder(call);
      if (value !== undefined) return value;
    }
    for (const key of [call.schemaName, call.purpose, "*"]) {
      if (key !== undefined && Object.hasOwn(this.responses, key)) return this.responses[key];
    }
    throw new Error(
      `MockProvider: no canned response for ${call.kind} call (schemaName=${call.schemaName ?? "-"}, purpose=${call.purpose})`,
    );
  }

  private record(kind: MockCall["kind"], opts: GenerateTextOptions, schemaName?: string): MockCall {
    const call: MockCall = {
      kind,
      purpose: opts.meta.purpose,
      tier: opts.tier ?? "standard",
      prompt: opts.prompt,
      meta: opts.meta,
      ...(schemaName !== undefined ? { schemaName } : {}),
      ...(opts.system !== undefined ? { system: opts.system } : {}),
      ...(opts.cachedContext !== undefined ? { cachedContext: opts.cachedContext } : {}),
    };
    this.calls.push(call);
    return call;
  }

  private static readonly identity = { provider: "mock", engine: MOCK_ENGINE, model: MOCK_ENGINE };

  generateText(opts: GenerateTextOptions): Promise<LlmResult<string>> {
    const call = this.record("text", opts);
    return trackCall(
      this.ledger,
      opts.meta,
      MockProvider.identity,
      async (): Promise<LlmResult<string>> => {
        const value = await this.resolve(call);
        const text = typeof value === "string" ? value : JSON.stringify(value);
        return { data: text, rawText: text, provider: "mock", engine: MOCK_ENGINE, model: MOCK_ENGINE, usage: zeroUsage() };
      },
      (r) => ({ ...MockProvider.identity, usage: r.usage }),
    );
  }

  generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
    const call = this.record("structured", opts, opts.schemaName);
    return trackCall(
      this.ledger,
      opts.meta,
      MockProvider.identity,
      async (): Promise<LlmResult<T>> => {
        const value = await this.resolve(call);
        const rawText = typeof value === "string" ? value : JSON.stringify(value);
        let data: T;
        if (typeof value === "string") {
          const parsed = parseStructuredText(value, opts.schema);
          if (!parsed.ok) throw this.invalid(opts.schemaName, parsed.error, rawText);
          data = parsed.data;
        } else {
          const parsed = opts.schema.safeParse(value);
          if (!parsed.success) throw this.invalid(opts.schemaName, formatZodError(parsed.error), rawText);
          data = parsed.data;
        }
        return { data, rawText, provider: "mock", engine: MOCK_ENGINE, model: MOCK_ENGINE, usage: zeroUsage() };
      },
      (r) => ({ ...MockProvider.identity, usage: r.usage }),
    );
  }

  private invalid(schemaName: string, error: string, rawText: string): LlmCallError {
    return new LlmCallError(`MockProvider: canned ${schemaName} response failed validation: ${error}`, {
      kind: "validation",
      ...MockProvider.identity,
      usage: zeroUsage(),
      rawText,
    });
  }
}

export interface MockAnswerEngineOptions {
  slot: string;
  persona: string;
  answer: string | ((prompt: string) => string);
  ledger?: LedgerSink;
}

/** Deterministic answer engine for unit tests (engineFamily "mock"). */
export class MockAnswerEngine implements AnswerEngine {
  readonly slot: string;
  readonly persona: string;
  readonly prompts: string[] = [];
  private readonly answerFor: (prompt: string) => string;
  private readonly ledger: LedgerSink | undefined;

  constructor(opts: MockAnswerEngineOptions) {
    assertTestEnvironment("MockAnswerEngine");
    this.slot = opts.slot;
    this.persona = opts.persona;
    const answer = opts.answer;
    this.answerFor = typeof answer === "string" ? () => answer : answer;
    this.ledger = opts.ledger;
  }

  ask(prompt: string, meta: LlmCallMeta): Promise<AnswerEngineResult> {
    this.prompts.push(prompt);
    const engine = `${MOCK_ENGINE}:${this.slot}`;
    return trackCall(
      this.ledger,
      meta,
      { provider: "mock", engine, model: MOCK_ENGINE },
      async (): Promise<AnswerEngineResult> => ({
        answer: this.answerFor(prompt),
        engine,
        engineFamily: "mock",
        model: MOCK_ENGINE,
        usage: zeroUsage(),
      }),
      (r) => ({ provider: "mock", engine: r.engine, model: r.model, usage: r.usage }),
    );
  }
}
