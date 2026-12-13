import Anthropic from "@anthropic-ai/sdk";
import pLimit from "p-limit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AnthropicProvider, buildSystemBlocks, type AnthropicClient } from "./anthropic.js";
import { AnthropicEngine } from "./engines.js";
import { LlmCallError, MemoryLedgerSink } from "./ledger.js";
import { computeCostUsd } from "./pricing.js";
import type { LlmCallMeta } from "./types.js";

const meta: LlmCallMeta = { purpose: "other" };

interface FakeMessageOpts {
  stop_reason?: Anthropic.StopReason;
  model?: string;
  stop_details?: Anthropic.RefusalStopDetails | null;
}

function message(text: string, opts: FakeMessageOpts = {}): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-sonnet-5-5",
    content: [{ type: "text", text, citations: null }],
    stop_reason: opts.stop_reason ?? "end_turn",
    stop_sequence: null,
    stop_details: opts.stop_details ?? null,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
    },
  } as unknown as Anthropic.Message;
}

type Step = Anthropic.Message | Error;

/** Fake SDK client: `parse` runs the real output_config.format.parse on the text, like the SDK. */
function fakeClient(steps: { create?: Step[]; parse?: Step[] }) {
  const create = vi.fn(async (_params: Anthropic.MessageCreateParamsNonStreaming) => {
    const step = steps.create?.shift();
    if (!step) throw new Error("unexpected create call");
    if (step instanceof Error) throw step;
    return step;
  });
  const parse = vi.fn(async (params: { output_config?: { format?: { parse(c: string): unknown } } }) => {
    const step = steps.parse?.shift();
    if (!step) throw new Error("unexpected parse call");
    if (step instanceof Error) throw step;
    const text = step.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
    return { ...step, parsed_output: params.output_config?.format?.parse(text) ?? null };
  });
  const client = { messages: { create, parse } } as unknown as AnthropicClient;
  return { client, create, parse };
}

const errBody = { type: "error", error: { type: "x", message: "boom" } };
const rateLimitError = () => new Anthropic.RateLimitError(429, errBody, "boom", new Headers());
const authError = () => new Anthropic.AuthenticationError(401, errBody, "boom", new Headers());
const serverError = () => new Anthropic.InternalServerError(500, errBody, "boom", new Headers());
const badRequestError = () => new Anthropic.BadRequestError(400, errBody, "unsupported schema", new Headers());

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildSystemBlocks", () => {
  it("puts cache_control on the last stable block only", () => {
    expect(buildSystemBlocks("SYS", "CTX")).toEqual([
      { type: "text", text: "SYS" },
      { type: "text", text: "CTX", cache_control: { type: "ephemeral" } },
    ]);
    expect(buildSystemBlocks("SYS")).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect(buildSystemBlocks(undefined, "CTX")).toEqual([
      { type: "text", text: "CTX", cache_control: { type: "ephemeral" } },
    ]);
    expect(buildSystemBlocks()).toBeUndefined();
  });
});

describe("AnthropicProvider.generateText", () => {
  it("sends a cache-friendly request without thinking/sampling params and costs it", async () => {
    const { client, create } = fakeClient({ create: [message("Hello.")] });
    const ledger = new MemoryLedgerSink();
    const llm = new AnthropicProvider({ client, ledger });

    const r = await llm.generateText({ system: "SYS", cachedContext: "CTX", prompt: "PROMPT", meta });

    const params = create.mock.calls[0]![0];
    expect(params).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 16_000,
      system: [
        { type: "text", text: "SYS" },
        { type: "text", text: "CTX", cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: "PROMPT" }],
      output_config: { effort: "medium" },
    });
    for (const banned of ["thinking", "temperature", "top_p", "top_k", "tools"]) expect(params).not.toHaveProperty(banned);

    const expectedCost = computeCostUsd("claude-sonnet-5-5", {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheWriteTokens: 200,
    });
    expect(r).toMatchObject({
      data: "Hello.",
      provider: "anthropic",
      engine: "anthropic-sdk:claude-sonnet-5-5",
      model: "claude-sonnet-5-5",
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200, costUsd: expectedCost },
    });
    expect(ledger.entries).toEqual([expect.objectContaining({ success: true, provider: "anthropic" })]);
  });

  it("maps tiers to models with env overrides", async () => {
    vi.stubEnv("LLM_MODEL_STRONG", "claude-opus-5-5-custom");
    const { client, create } = fakeClient({ create: [message("a"), message("b"), message("c")] });
    const llm = new AnthropicProvider({ client });
    await llm.generateText({ prompt: "p", tier: "fast", meta });
    await llm.generateText({ prompt: "p", tier: "strong", meta });
    await llm.generateText({ prompt: "p", maxTokens: 500, meta });
    expect(create.mock.calls.map((c) => c[0].model)).toEqual(["claude-haiku-5-5", "claude-opus-5-5-custom", "claude-sonnet-5-5"]);
    expect(create.mock.calls[2]![0].max_tokens).toBe(500);
    expect(create.mock.calls[0]![0]).not.toHaveProperty("system");
  });

  it("throws on refusal before reading content, recording the spend", async () => {
    const { client } = fakeClient({
      create: [
        message("", {
          stop_reason: "refusal",
          stop_details: { type: "refusal", category: "cyber", explanation: "declined" },
        }),
      ],
    });
    const ledger = new MemoryLedgerSink();
    const err = await new AnthropicProvider({ client, ledger }).generateText({ prompt: "p", meta }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmCallError);
    expect(err).toMatchObject({ kind: "refusal", message: expect.stringContaining("category=cyber") });
    expect(ledger.entries[0]).toMatchObject({ success: false });
    expect(ledger.entries[0]!.usage.costUsd).toBeGreaterThan(0);
  });

  it("throws on max_tokens truncation", async () => {
    const { client } = fakeClient({ create: [message("partial...", { stop_reason: "max_tokens" })] });
    await expect(new AnthropicProvider({ client }).generateText({ prompt: "p", meta })).rejects.toMatchObject({
      kind: "max_tokens",
      rawText: "partial...",
    });
  });

  it("maps typed SDK errors without string matching", async () => {
    const cases: [Error, string][] = [
      [rateLimitError(), "rate_limited"],
      [authError(), "auth"],
      [serverError(), "server"],
      [new Anthropic.APIConnectionTimeoutError(), "timeout"],
    ];
    for (const [error, kind] of cases) {
      const { client } = fakeClient({ create: [error] });
      const ledger = new MemoryLedgerSink();
      const err = await new AnthropicProvider({ client, ledger }).generateText({ prompt: "p", meta }).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind, cause: error });
      expect(ledger.entries[0]).toMatchObject({ success: false, engine: "anthropic-sdk:claude-sonnet-5-5" });
    }
  });
});

describe("AnthropicProvider.generateStructured", () => {
  const schema = z.object({ title: z.string(), score: z.number().int().max(5) });

  it("uses messages.parse with a JSON-schema output format", async () => {
    const { client, parse, create } = fakeClient({ parse: [message('{"title":"T","score":4}')] });
    const r = await new AnthropicProvider({ client }).generateStructured({ prompt: "p", schema, schemaName: "Rating", meta });
    expect(r.data).toEqual({ title: "T", score: 4 });
    expect(create).not.toHaveBeenCalled();
    const params = parse.mock.calls[0]![0] as unknown as { output_config: { effort: string; format: { type: string } } };
    expect(params.output_config.effort).toBe("medium");
    expect(params.output_config.format.type).toBe("json_schema");
  });

  it("repairs when parsed_output is null, quoting the Zod error in a follow-up turn", async () => {
    const { client, parse } = fakeClient({
      parse: [message('{"title":"T","score":9}'), message('{"title":"T","score":5}')],
    });
    const ledger = new MemoryLedgerSink();
    const r = await new AnthropicProvider({ client, ledger }).generateStructured({
      prompt: "p",
      schema,
      schemaName: "Rating",
      meta,
    });
    expect(r.data).toEqual({ title: "T", score: 5 });
    const second = parse.mock.calls[1]![0] as unknown as { messages: Anthropic.MessageParam[] };
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1]).toMatchObject({ role: "assistant" });
    expect(second.messages[2]!.content).toMatch(/<validation_error>[\s\S]*score[\s\S]*<\/validation_error>/);
    expect(r.usage.inputTokens).toBe(200);
    expect(ledger.entries).toHaveLength(1);
  });

  it("falls back to text mode when the format path is rejected", async () => {
    const { client, parse, create } = fakeClient({
      parse: [badRequestError()],
      create: [message('Here it is:\n```json\n{"title":"T","score":3}\n```')],
    });
    const r = await new AnthropicProvider({ client }).generateStructured({ prompt: "p", schema, schemaName: "Rating", meta });
    expect(r.data).toEqual({ title: "T", score: 3 });
    expect(parse).toHaveBeenCalledTimes(1);
    const textParams = create.mock.calls[0]![0];
    expect(textParams.messages[0]!.content).toContain("Respond with only a JSON object");
    expect(textParams.output_config).toEqual({ effort: "medium" });
  });

  it("gives up after maxRepairs with a validation error", async () => {
    const { client } = fakeClient({ parse: [message("{}"), message('{"title":1}')] });
    const ledger = new MemoryLedgerSink();
    await expect(
      new AnthropicProvider({ client, ledger }).generateStructured({ prompt: "p", schema, schemaName: "Rating", meta }),
    ).rejects.toMatchObject({ kind: "validation", rawText: '{"title":1}' });
    expect(ledger.entries[0]).toMatchObject({ success: false });
    expect(ledger.entries[0]!.usage.inputTokens).toBe(200);
  });
});

describe("AnthropicEngine", () => {
  it("answers via the SDK and records one ledger row", async () => {
    const { client, create } = fakeClient({ create: [message(" An answer. ", { model: "claude-haiku-5-5" })] });
    const ledger = new MemoryLedgerSink();
    const engine = new AnthropicEngine({ slot: "engine_b", persona: "p", model: "haiku", client, ledger, limiter: pLimit(1) });
    const r = await engine.ask("q", { purpose: "aeo_probe" });
    expect(create.mock.calls[0]![0].model).toBe("claude-haiku-5-5");
    expect(r).toMatchObject({ answer: "An answer.", engine: "anthropic-sdk:claude-haiku-5-5", engineFamily: "anthropic" });
    expect(ledger.entries).toEqual([expect.objectContaining({ success: true, provider: "anthropic" })]);
  });
});

it("passes per-request cancellation to the SDK and records a cancelled result", async () => {
  const signal = new AbortController().signal;
  const { client, create } = fakeClient({ create: [new Anthropic.APIUserAbortError()] });
  const ledger = new MemoryLedgerSink();
  const provider = new AnthropicProvider({ client, ledger });
  await expect(provider.generateText({ prompt: "fixture", meta: { purpose: "other" }, signal })).rejects.toMatchObject({ kind: "cancelled" });
  expect(create).toHaveBeenCalledWith(expect.anything(), { signal });
  expect(ledger.entries).toEqual([expect.objectContaining({ success: false, provider: "anthropic" })]);
});
