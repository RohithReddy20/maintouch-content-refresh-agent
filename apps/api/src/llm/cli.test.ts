import { existsSync, readFileSync } from "node:fs";
import pLimit from "p-limit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CliOutputParseError,
  CliProvider,
  ClaudeCliRunner,
  buildClaudeCliArgs,
  claudeChildEnv,
  nodeSpawner,
  parseClaudeCliStdout,
  type SpawnRequest,
  type SpawnResult,
  type Spawner,
} from "./cli.js";
import { LlmCallError, MemoryLedgerSink } from "./ledger.js";
import type { LlmCallMeta } from "./types.js";

const meta: LlmCallMeta = { purpose: "other", workspaceId: null };

/** Real stdout captured from `claude -p --output-format json ...`. */
const SAMPLE_STDOUT =
  '{"type":"result","subtype":"success","is_error":false,"result":"{\\"ok\\":true}","total_cost_usd":0.0099,"duration_api_ms":927,"usage":{"input_tokens":2,"cache_creation_input_tokens":2400,"cache_read_input_tokens":649,"output_tokens":27},"modelUsage":{"claude-sonnet-5-5":{"inputTokens":2,"outputTokens":27,"costUSD":0.0099}}}';

function cliStdout(result: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result,
    total_cost_usd: 0.0099,
    duration_api_ms: 900,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 },
    modelUsage: { "claude-sonnet-5-5": { inputTokens: 10, outputTokens: 20 } },
    ...overrides,
  });
}

function fakeSpawner(handler: (req: SpawnRequest, index: number) => Partial<SpawnResult> | Promise<Partial<SpawnResult>>) {
  const calls: SpawnRequest[] = [];
  const spawner: Spawner = async (req) => {
    calls.push(req);
    const r = await handler(req, calls.length - 1);
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 42, ...r };
  };
  return { spawner, calls };
}

function provider(spawner: Spawner, ledger = new MemoryLedgerSink()) {
  return { ledger, llm: new CliProvider({ spawner, ledger, limiter: pLimit(8), timeoutMs: 1_000 }) };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("parseClaudeCliStdout", () => {
  it("parses the real success shape", () => {
    const p = parseClaudeCliStdout(SAMPLE_STDOUT, "sonnet");
    expect(p).toEqual({
      text: '{"ok":true}',
      isError: false,
      subtype: "success",
      model: "claude-sonnet-5-5",
      inputTokens: 2,
      outputTokens: 27,
      cacheReadTokens: 649,
      cacheWriteTokens: 2400,
      totalCostUsd: 0.0099,
      apiDurationMs: 927,
    });
  });

  it("flags is_error and error subtypes", () => {
    const p = parseClaudeCliStdout(
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 529 overloaded" }),
    );
    expect(p.isError).toBe(true);
    expect(p.subtype).toBe("error_during_execution");
    expect(p.text).toContain("529");
    expect(parseClaudeCliStdout(JSON.stringify({ subtype: "error_max_turns", result: "" })).isError).toBe(true);
  });

  it("tolerates missing modelUsage / usage / cost", () => {
    const p = parseClaudeCliStdout(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hi" }));
    expect(p.model).toBeNull();
    expect(p.totalCostUsd).toBeNull();
    expect(p.inputTokens).toBe(0);
  });

  it("picks the modelUsage key matching the alias", () => {
    const stdout = cliStdout("x", { modelUsage: { "claude-haiku-5-5": {}, "claude-opus-5-5": {} } });
    expect(parseClaudeCliStdout(stdout, "opus").model).toBe("claude-opus-5-5");
    expect(parseClaudeCliStdout(stdout).model).toBe("claude-haiku-5-5");
  });

  it("accepts a message array and uses its result entry", () => {
    const stdout = JSON.stringify([{ type: "system" }, JSON.parse(SAMPLE_STDOUT)]);
    expect(parseClaudeCliStdout(stdout).text).toBe('{"ok":true}');
  });

  it("throws on non-JSON stdout", () => {
    expect(() => parseClaudeCliStdout("Error: not logged in")).toThrow(CliOutputParseError);
    expect(() => parseClaudeCliStdout("")).toThrow(CliOutputParseError);
  });
});

describe("invocation", () => {
  it("builds the verified argv", () => {
    expect(buildClaudeCliArgs("sonnet")).toEqual([
      "-p",
      "--output-format",
      "json",
      "--model",
      "sonnet",
      "--max-turns",
      "1",
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--setting-sources",
      "",
    ]);
    expect(buildClaudeCliArgs("haiku", "Be terse.").slice(-2)).toEqual(["--system-prompt", "Be terse."]);
    expect(buildClaudeCliArgs("opus", "  ")).not.toContain("--system-prompt");
  });

  it("removes CLAUDECODE from the child env only", () => {
    const env = claudeChildEnv({ CLAUDECODE: "1", PATH: "/bin", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("CliProvider.generateText", () => {
  it("sends the prompt on stdin, system via a private file, and reports real usage", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    let system = "";
    const { spawner, calls } = fakeSpawner(req => {
      system = readFileSync(req.args.at(-1)!, "utf8");
      return { stdout: SAMPLE_STDOUT, durationMs: 1234 };
    });
    const { llm, ledger } = provider(spawner);

    const r = await llm.generateText({ system: "SYS", cachedContext: "CTX", prompt: "PROMPT", meta });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.command).toBe("claude");
    // cachedContext rides in the (stable, cacheable) system prompt; stdin carries only the call-specific prompt.
    expect(call.args).toEqual([...buildClaudeCliArgs("sonnet"), "--system-prompt-file", expect.any(String)]);
    expect(system).toBe("SYS\n\nCTX");
    expect(existsSync(call.args.at(-1)!)).toBe(false);
    expect(call.stdin).toBe("PROMPT");
    expect(call.args.join(" ")).not.toContain("PROMPT");
    expect(call.env.CLAUDECODE).toBeUndefined();
    expect(call.timeoutMs).toBe(1_000);

    expect(r).toMatchObject({
      data: '{"ok":true}',
      provider: "cli",
      engine: "claude-cli:sonnet(claude-sonnet-5-5)",
      model: "claude-sonnet-5-5",
      usage: {
        inputTokens: 2,
        outputTokens: 27,
        cacheReadTokens: 649,
        cacheWriteTokens: 2400,
        costUsd: 0.0099,
        costIsEstimate: false,
        latencyMs: 1234,
      },
    });
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ success: true, provider: "cli", engine: r.engine, model: r.model });
  });

  it("maps tiers to CLI aliases", async () => {
    const { spawner, calls } = fakeSpawner(() => ({ stdout: cliStdout("ok") }));
    const { llm } = provider(spawner);
    await llm.generateText({ prompt: "p", tier: "fast", meta });
    await llm.generateText({ prompt: "p", tier: "strong", meta });
    await llm.generateText({ prompt: "p", meta });
    expect(calls.map((c) => c.args[c.args.indexOf("--model") + 1])).toEqual(["haiku", "opus", "sonnet"]);
  });

  it("falls back to the alias and a price-table estimate when modelUsage/cost are missing", async () => {
    const stdout = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "hello",
      usage: { input_tokens: 1000, output_tokens: 100 },
    });
    const { spawner } = fakeSpawner(() => ({ stdout }));
    const { llm } = provider(spawner);
    const r = await llm.generateText({ prompt: "p", tier: "fast", meta });
    expect(r.engine).toBe("claude-cli:haiku");
    expect(r.model).toBe("haiku");
    expect(r.usage.costIsEstimate).toBe(true);
    expect(r.usage.costUsd).toBeCloseTo((1000 * 0.1 + 100 * 0.5) / 1e6, 12);
  });

  it("throws on is_error, records the failure with reported usage, and rethrows", async () => {
    const stdout = cliStdout("API Error: 529 Overloaded", { is_error: true, subtype: "error_during_execution" });
    const { spawner } = fakeSpawner(() => ({ stdout, exitCode: 1, stderr: "boom" }));
    const { llm, ledger } = provider(spawner);
    const err = await llm.generateText({ prompt: "p", meta }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmCallError);
    expect((err as LlmCallError).kind).toBe("cli_error");
    expect((err as LlmCallError).message).toContain("529 Overloaded");
    expect((err as LlmCallError).message).toContain("stderr: boom");
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ success: false, engine: "claude-cli:sonnet(claude-sonnet-5-5)" });
    expect(ledger.entries[0]!.usage.costUsd).toBe(0.0099);
    expect(ledger.entries[0]!.error).toContain("529");
  });

  it("reports non-zero exit without JSON using a stderr excerpt", async () => {
    const { spawner } = fakeSpawner(() => ({ exitCode: 2, stderr: "error: unknown option '--tools'" }));
    const { llm, ledger } = provider(spawner);
    await expect(llm.generateText({ prompt: "p", meta })).rejects.toMatchObject({
      kind: "process",
      message: expect.stringContaining("unknown option '--tools'"),
    });
    expect(ledger.entries[0]).toMatchObject({ success: false, engine: "claude-cli:sonnet", model: "sonnet" });
  });

  it("reports timeouts", async () => {
    const { spawner } = fakeSpawner(() => ({ timedOut: true, exitCode: null, signal: "SIGTERM", durationMs: 1000 }));
    const { llm, ledger } = provider(spawner);
    await expect(llm.generateText({ prompt: "p", meta })).rejects.toMatchObject({ kind: "timeout" });
    expect(ledger.entries[0]).toMatchObject({ success: false });
    expect(ledger.entries[0]!.usage.latencyMs).toBe(1000);
  });

  it("reports spawn failures", async () => {
    const spawner: Spawner = async () => {
      throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    };
    const { llm, ledger } = provider(spawner);
    await expect(llm.generateText({ prompt: "p", meta })).rejects.toMatchObject({
      kind: "process",
      message: expect.stringContaining("CLAUDE_CLI_BIN"),
    });
    expect(ledger.entries).toHaveLength(1);
  });

  it("treats an empty result as a failure", async () => {
    const { spawner } = fakeSpawner(() => ({ stdout: cliStdout("  ") }));
    const { llm } = provider(spawner);
    await expect(llm.generateText({ prompt: "p", meta })).rejects.toMatchObject({ kind: "empty" });
  });

  it("respects the concurrency limiter", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { spawner } = fakeSpawner(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return { stdout: cliStdout("ok") };
    });
    const llm = new CliProvider({ spawner, limiter: pLimit(2) });
    await Promise.all(Array.from({ length: 6 }, () => llm.generateText({ prompt: "p", meta })));
    expect(maxInFlight).toBe(2);
  });
});

describe("CliProvider.generateStructured", () => {
  const schema = z.object({ title: z.string().min(3), score: z.number().int().min(0).max(5) });

  it("appends the JSON Schema instruction and validates the output", async () => {
    const { spawner, calls } = fakeSpawner(() => ({ stdout: cliStdout('```json\n{"title":"Hello","score":4}\n```') }));
    const { llm, ledger } = provider(spawner);
    const r = await llm.generateStructured({ prompt: "Rate it.", schema, schemaName: "Rating", meta });
    expect(r.data).toEqual({ title: "Hello", score: 4 });
    expect(calls[0]!.stdin.startsWith("Rate it.\n\nRespond with only a JSON object")).toBe(true);
    expect(calls[0]!.stdin).toContain('"score"');
    expect(ledger.entries).toHaveLength(1);
  });

  it("re-asks once with the validation error and previous output, summing usage", async () => {
    const bad = '{"title":"Hi","score":9}';
    const { spawner, calls } = fakeSpawner((_req, i) => ({
      stdout: cliStdout(i === 0 ? bad : '{"title":"Hello","score":5}'),
      durationMs: 100,
    }));
    const { llm, ledger } = provider(spawner);
    const r = await llm.generateStructured({ prompt: "Rate it.", cachedContext: "CTX", schema, schemaName: "Rating", meta });

    expect(r.data).toEqual({ title: "Hello", score: 5 });
    expect(calls).toHaveLength(2);
    const repair = calls[1]!.stdin;
    expect(repair.startsWith("Rate it.\n\nRespond with only a JSON object")).toBe(true);
    expect(calls[1]!.args.slice(-2)).toEqual(["--system-prompt-file", expect.any(String)]);
    expect(repair).toContain(`<previous_response>\n${bad}\n</previous_response>`);
    expect(repair).toMatch(/<validation_error>[\s\S]*title[\s\S]*score[\s\S]*<\/validation_error>/);
    expect(r.usage.costUsd).toBeCloseTo(0.0198, 9);
    expect(r.usage.inputTokens).toBe(20);
    expect(r.usage.latencyMs).toBe(200);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ success: true });
    expect(ledger.entries[0]!.usage.costUsd).toBeCloseTo(0.0198, 9);
  });

  it("fails with a validation error after the repair attempt and records total spend", async () => {
    const { spawner, calls } = fakeSpawner(() => ({ stdout: cliStdout("I'd rather not.") }));
    const { llm, ledger } = provider(spawner);
    const err = (await llm
      .generateStructured({ prompt: "p", schema, schemaName: "Rating", meta })
      .catch((e: unknown) => e)) as LlmCallError;
    expect(err).toBeInstanceOf(LlmCallError);
    expect(err.kind).toBe("validation");
    expect(err.message).toContain("after 2 attempt(s)");
    expect(err.rawText).toBe("I'd rather not.");
    expect(calls).toHaveLength(2);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ success: false });
    expect(ledger.entries[0]!.usage.costUsd).toBeCloseTo(0.0198, 9);
  });

  it("honours maxRepairs: 0", async () => {
    const { spawner, calls } = fakeSpawner(() => ({ stdout: cliStdout("{}") }));
    const { llm } = provider(spawner);
    await expect(llm.generateStructured({ prompt: "p", schema, schemaName: "Rating", maxRepairs: 0, meta })).rejects.toMatchObject({
      kind: "validation",
    });
    expect(calls).toHaveLength(1);
  });

  it("carries earlier attempts' usage into a later transport failure", async () => {
    const { spawner } = fakeSpawner((_req, i) =>
      i === 0 ? { stdout: cliStdout("not json") } : { timedOut: true, exitCode: null, durationMs: 50 },
    );
    const { llm, ledger } = provider(spawner);
    await expect(llm.generateStructured({ prompt: "p", schema, schemaName: "Rating", meta })).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(ledger.entries[0]!.usage.costUsd).toBe(0.0099);
  });
});

describe("ClaudeCliRunner + nodeSpawner (real child processes, no network)", () => {
  it("pipes stdin and captures stdout", async () => {
    const r = await nodeSpawner({
      command: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      stdin: "hello from stdin",
      env: process.env,
      timeoutMs: 10_000,
    });
    expect(r).toMatchObject({ exitCode: 0, stdout: "hello from stdin", timedOut: false });
  });

  it("kills the child on timeout", async () => {
    const r = await nodeSpawner({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      stdin: "",
      env: process.env,
      timeoutMs: 200,
    });
    expect(r.timedOut).toBe(true);
    expect(r.signal).toBe("SIGTERM");
    expect(r.durationMs).toBeLessThan(5_000);
  });

  it("rejects when the binary does not exist", async () => {
    await expect(
      nodeSpawner({ command: "definitely-not-a-binary-7f3a", args: [], stdin: "", env: process.env, timeoutMs: 1_000 }),
    ).rejects.toThrow(/ENOENT/);
  });

  it("runner surfaces a missing binary as a process error", async () => {
    const runner = new ClaudeCliRunner({ command: "definitely-not-a-binary-7f3a", limiter: pLimit(1) });
    await expect(runner.run({ model: "haiku", prompt: "p" })).rejects.toMatchObject({ kind: "process" });
  });
});

it("enforces the smaller of the requested output cap and the worker user's Claude cap", async () => {
  const { spawner, calls } = fakeSpawner(() => ({ stdout: cliStdout("ok") }));
  const llm = new CliProvider({ spawner });
  vi.stubEnv("CLAUDE_CODE_MAX_OUTPUT_TOKENS", "1600");
  try {
    await llm.generateText({ prompt: "brief", maxTokens: 8000, meta: { purpose: "other" } });
    await llm.generateText({ prompt: "brief", maxTokens: 1000, meta: { purpose: "other" } });
    expect(calls.map(req => req.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS)).toEqual(["1600", "1000"]);
  } finally {
    vi.unstubAllEnvs();
  }
});
