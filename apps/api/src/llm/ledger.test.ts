import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.js";
import { llmCostLedger } from "../db/schema.js";
import { DbLedgerSink, LlmCallError, MemoryLedgerSink, addUsage, trackCall, zeroUsage } from "./ledger.js";
import type { LedgerEntry, LedgerSink, LlmUsage } from "./types.js";

const usage = (over: Partial<LlmUsage> = {}): LlmUsage => ({ ...zeroUsage(), ...over });
const identity = { provider: "cli", engine: "claude-cli:sonnet", model: "sonnet" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("usage helpers", () => {
  it("adds usage and propagates the estimate flag", () => {
    const sum = addUsage(usage({ inputTokens: 1, costUsd: 0.1, latencyMs: 5 }), usage({ inputTokens: 2, costUsd: 0.2, costIsEstimate: true, latencyMs: 7 }));
    expect(sum).toMatchObject({ inputTokens: 3, costIsEstimate: true, latencyMs: 12 });
    expect(sum.costUsd).toBeCloseTo(0.3, 12);
  });
});

describe("trackCall", () => {
  it("records success with the result's identity", async () => {
    const sink = new MemoryLedgerSink();
    const out = await trackCall(sink, { purpose: "judge" }, identity, async () => ({ v: 1 }), () => ({
      ...identity,
      engine: "claude-cli:sonnet(claude-sonnet-5-5)",
      usage: usage({ costUsd: 0.5 }),
    }));
    expect(out).toEqual({ v: 1 });
    expect(sink.entries).toEqual([
      expect.objectContaining({ success: true, engine: "claude-cli:sonnet(claude-sonnet-5-5)", meta: { purpose: "judge" } }),
    ]);
    expect(sink.totalCostUsd()).toBe(0.5);
  });

  it("records failures with LlmCallError usage and rethrows the original error", async () => {
    const sink = new MemoryLedgerSink();
    const err = new LlmCallError("nope", { kind: "validation", ...identity, model: "claude-sonnet-5-5", usage: usage({ costUsd: 0.02 }) });
    await expect(trackCall(sink, { purpose: "other" }, identity, () => Promise.reject(err), () => ({ ...identity, usage: usage() }))).rejects.toBe(err);
    expect(sink.entries[0]).toMatchObject({ success: false, error: "nope", model: "claude-sonnet-5-5" });
    expect(sink.entries[0]!.usage.costUsd).toBe(0.02);
  });

  it("records unknown errors with the fallback identity", async () => {
    const sink = new MemoryLedgerSink();
    await expect(trackCall(sink, { purpose: "other" }, identity, () => Promise.reject(new Error("x")), () => ({ ...identity, usage: usage() }))).rejects.toThrow("x");
    expect(sink.entries[0]).toMatchObject({ success: false, ...identity, error: "x" });
  });

  it("never lets a broken sink mask the LLM outcome", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: LedgerSink = { record: () => Promise.reject(new Error("db down")) };
    await expect(trackCall(broken, { purpose: "other" }, identity, async () => "ok", () => ({ ...identity, usage: usage() }))).resolves.toBe("ok");
    await expect(trackCall(broken, { purpose: "other" }, identity, () => Promise.reject(new Error("llm failed")), () => ({ ...identity, usage: usage() }))).rejects.toThrow("llm failed");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("db down"));
  });
});

describe("DbLedgerSink", () => {
  it("maps an entry onto llm_cost_ledger columns", async () => {
    const values = vi.fn(async (_row: unknown) => {});
    const insert = vi.fn((_table: unknown) => ({ values }));
    const sink = new DbLedgerSink({ insert } as unknown as Db);
    const entry: LedgerEntry = {
      meta: { purpose: "aeo_probe", workspaceId: "ws-1", aeoProbeRunId: "run-9" },
      provider: "cli",
      engine: "codex-cli:gpt-6.2-sol",
      model: "gpt-6.2-sol",
      usage: usage({ inputTokens: 10.4, outputTokens: 3, costUsd: 0.001, costIsEstimate: true, latencyMs: 1234.6 }),
      success: false,
      error: "e".repeat(5000),
    };
    await sink.record(entry);
    expect(insert).toHaveBeenCalledWith(llmCostLedger);
    const row = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(row).toMatchObject({
      workspaceId: "ws-1",
      refreshRunId: null,
      runStepId: null,
      aeoProbeRunId: "run-9",
      purpose: "aeo_probe",
      provider: "cli",
      engine: "codex-cli:gpt-6.2-sol",
      model: "gpt-6.2-sol",
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.001,
      costIsEstimate: true,
      latencyMs: 1235,
      success: false,
    });
    expect((row.error as string).length).toBe(4000);
  });
});
