import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryLedgerSink } from "./ledger.js";
import { MockAnswerEngine, MockProvider, isTestEnvironment } from "./mock.js";
import type { LlmCallMeta } from "./types.js";

const meta: LlmCallMeta = { purpose: "judge" };

/** Temporarily make the process look like a live (non-test) run. */
function withLiveEnv<T>(fn: () => T): T {
  const saved = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
  process.env.NODE_ENV = "production";
  delete process.env.VITEST;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("test-environment guard", () => {
  it("detects NODE_ENV=test or VITEST", () => {
    expect(isTestEnvironment({ NODE_ENV: "test" })).toBe(true);
    expect(isTestEnvironment({ VITEST: "true" })).toBe(true);
    expect(isTestEnvironment({ NODE_ENV: "production" })).toBe(false);
    expect(isTestEnvironment({})).toBe(false);
  });

  it("MockProvider and MockAnswerEngine refuse to construct outside tests", () => {
    withLiveEnv(() => {
      expect(() => new MockProvider()).toThrow(/test-only/);
      expect(() => new MockAnswerEngine({ slot: "a", persona: "p", answer: "x" })).toThrow(/test-only/);
    });
    expect(() => new MockProvider()).not.toThrow();
  });
});

describe("MockProvider", () => {
  const schema = z.object({ verdict: z.enum(["pass", "fail"]) });

  it("serves canned responses by schemaName, then purpose, then *", async () => {
    const llm = new MockProvider({
      responses: { Verdict: { verdict: "pass" }, judge: "judge text", "*": "default" },
    });
    expect((await llm.generateStructured({ prompt: "p", schema, schemaName: "Verdict", meta })).data).toEqual({
      verdict: "pass",
    });
    expect((await llm.generateText({ prompt: "p", meta })).data).toBe("judge text");
    expect((await llm.generateText({ prompt: "p", meta: { purpose: "other" } })).data).toBe("default");
  });

  it("parses string responses for structured calls and validates them", async () => {
    const llm = new MockProvider({ responses: { Verdict: '```json\n{"verdict":"fail"}\n```', Bad: { verdict: "maybe" } } });
    expect((await llm.generateStructured({ prompt: "p", schema, schemaName: "Verdict", meta })).data).toEqual({
      verdict: "fail",
    });
    await expect(llm.generateStructured({ prompt: "p", schema, schemaName: "Bad", meta })).rejects.toMatchObject({
      kind: "validation",
    });
  });

  it("uses a responder function, records calls, and returns zero-cost usage", async () => {
    const ledger = new MemoryLedgerSink();
    const llm = new MockProvider({
      ledger,
      responder: (call) => (call.kind === "structured" ? { verdict: call.prompt.includes("good") ? "pass" : "fail" } : undefined),
      responses: { "*": "fallthrough" },
    });
    const r = await llm.generateStructured({ prompt: "a good page", system: "S", tier: "strong", schema, schemaName: "V", meta });
    expect(r).toMatchObject({ data: { verdict: "pass" }, provider: "mock", engine: "mock", model: "mock" });
    expect(r.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      costIsEstimate: false,
      latencyMs: 0,
    });
    expect((await llm.generateText({ prompt: "x", meta })).data).toBe("fallthrough");
    expect(llm.calls).toEqual([
      expect.objectContaining({ kind: "structured", schemaName: "V", purpose: "judge", tier: "strong", system: "S" }),
      expect.objectContaining({ kind: "text", tier: "standard", prompt: "x" }),
    ]);
    expect(ledger.entries.map((e) => e.provider)).toEqual(["mock", "mock"]);
  });

  it("throws (and records) when nothing matches", async () => {
    const ledger = new MemoryLedgerSink();
    const llm = new MockProvider({ ledger });
    await expect(llm.generateText({ prompt: "p", meta })).rejects.toThrow(/no canned response/);
    expect(ledger.entries).toEqual([expect.objectContaining({ success: false })]);
  });
});

describe("MockAnswerEngine", () => {
  it("answers deterministically", async () => {
    const engine = new MockAnswerEngine({ slot: "engine_a", persona: "p", answer: (q) => `echo: ${q}` });
    const r = await engine.ask("hi", { purpose: "aeo_probe" });
    expect(r).toMatchObject({ answer: "echo: hi", engine: "mock:engine_a", engineFamily: "mock" });
    expect(engine.prompts).toEqual(["hi"]);
  });
});
