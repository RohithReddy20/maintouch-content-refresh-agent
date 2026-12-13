import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pLimit from "p-limit";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryLedgerSink } from "./ledger.js";
import { CodexProvider, GeminiProvider, subscriptionAnswerEngine } from "./subscription.js";
import { cliEnvironment, nodeSpawner, runLimited, type SpawnRequest, type SpawnResult } from "./subprocess.js";
import { parseStructuredText, structuredOutputInstruction } from "./json.js";

const meta = { purpose: "other" } as const;
const result = (overrides: Partial<SpawnResult> = {}): SpawnResult => ({
  exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 10, timedOut: false, ...overrides,
});

describe("local subscription providers", () => {
  it("runs Codex in an empty directory and validates a repaired answer from its output file", async () => {
    const ledger = new MemoryLedgerSink();
    const calls: SpawnRequest[] = [];
    const provider = new CodexProvider({
      ledger,
      model: "fixture-model",
      spawner: async req => {
        calls.push(req);
        const out = req.args[req.args.indexOf("-o") + 1]!;
        writeFileSync(out, calls.length === 1 ? '{"rating":"invalid"}' : '{"rating":5}');
        return result({ stdout: [
          '{"type":"item.completed","item":{"type":"agent_message","text":"not the final response"}}',
          '{"type":"turn.completed","usage":{"input_tokens":80,"output_tokens":20,"cached_input_tokens":10,"cache_write_input_tokens":0}}',
        ].join("\n") });
      },
    });
    const reply = await provider.generateStructured({
      system: "editor", cachedContext: "site facts", prompt: "Please rate the article.",
      schema: z.object({ rating: z.number() }), schemaName: "Rating", meta,
    });
    expect(reply).toMatchObject({ data: { rating: 5 }, model: "fixture-model", provider: "codex", engine: "codex-cli:fixture-model" });
    expect(reply.usage).toMatchObject({ inputTokens: 140, cacheReadTokens: 20, outputTokens: 40 });
    expect(ledger.entries).toEqual([expect.objectContaining({ provider: "codex", success: true, usage: reply.usage })]);
    expect(calls).toHaveLength(2);
    for (const req of calls) {
      expect(req.args).toEqual(expect.arrayContaining(["--model", "fixture-model", "--ephemeral", "--json", 'default_permissions="maintouch"']));
      expect(req.args.join(" ")).not.toContain("site facts");
      expect(req.stdin).toContain("editor\n\nsite facts\n\nPlease rate the article.");
      expect(existsSync(req.cwd!)).toBe(false);
      expect(existsSync(req.args[req.args.indexOf("-o") + 1]!)).toBe(false);
    }
    expect(calls[1]!.stdin).toContain("<validation_error>");
  });

  it("uses Gemini headless JSON, disables tools and accounts for tokens across routed models", async () => {
    const calls: SpawnRequest[] = [];
    const ledger = new MemoryLedgerSink();
    const provider = new GeminiProvider({
      ledger,
      spawner: async req => {
        calls.push(req);
        expect(readFileSync(req.args[req.args.indexOf("--policy") + 1]!, "utf8")).toContain('decision = "deny"');
        expect(req.env.GEMINI_CLI_TRUST_WORKSPACE).toBe("true");
        expect(JSON.parse(readFileSync(join(req.cwd!, ".gemini", "settings.json"), "utf8"))).toMatchObject({
          tools: { core: [] }, model: { maxSessionTurns: 1 }, hooksConfig: { enabled: false },
          modelConfigs: { customOverrides: [expect.objectContaining({ modelConfig: { generateContentConfig: { maxOutputTokens: 8000 } } })] },
        });
        return result({ stdout: JSON.stringify({
          response: '["review"]',
          stats: { models: {
            "gemini-3-flash-preview": { tokens: { input: 8, prompt: 10, cached: 2, candidates: 5, thoughts: 1 } },
            "gemini-3.1-pro-preview": { tokens: { prompt: 100, cached: 10, candidates: 2 } },
          } },
        }) });
      },
    });
    const reply = await provider.generateStructured({
      prompt: "Check the site", cachedContext: "facts", maxTokens: 8000, schema: z.array(z.string()), schemaName: "Reviews", meta,
    });
    expect(reply).toMatchObject({
      data: ["review"], provider: "gemini", model: "gemini-3-flash-preview,gemini-3.1-pro-preview",
      usage: { inputTokens: 98, outputTokens: 8, cacheReadTokens: 12, costIsEstimate: true, latencyMs: 10 },
    });
    expect(reply.usage.costUsd).toBeCloseTo((8 * 0.5 + 6 * 3 + 2 * 0.05 + 90 * 2 + 2 * 12 + 10 * 0.2) / 1e6, 9);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.stdin).toContain("JSON array");
    expect(calls[0]!.stdin).toContain("facts\n\nCheck the site");
    expect(calls[0]!.args.join(" ")).not.toContain("facts");
    expect(existsSync(calls[0]!.cwd!)).toBe(false);
    expect(ledger.entries[0]).toMatchObject({ provider: "gemini", success: true, usage: reply.usage });
  });

  it("attributes failed attempts to the selected provider and explains how to sign in", async () => {
    for (const provider of ["codex", "gemini"] as const) {
      const ledger = new MemoryLedgerSink();
      const spawner = async () => result({ exitCode: 1, stderr: "Please set an Auth method in your settings" });
      const llm = provider === "codex" ? new CodexProvider({ spawner, ledger }) : new GeminiProvider({ spawner, ledger });
      await expect(llm.generateText({ prompt: "hi", meta })).rejects.toMatchObject({ kind: "auth", provider, message: expect.stringContaining("Sign in") });
      expect(ledger.entries).toEqual([expect.objectContaining({ provider, success: false })]);
    }
  });

  it.each([
    [result({ timedOut: true, signal: "SIGTERM", exitCode: null }), "timeout"],
    [result({ stdout: "{bad" }), "parse"],
    [result({ stdout: '{"response":"  "}' }), "empty"],
    [result({ stdout: '{"response":"partial","error":{"message":"quota exceeded"}}' }), "rate_limited"],
  ] as const)("rejects unusable Gemini envelopes and statuses", async (spawnResult, kind) => {
    const provider = new GeminiProvider({ spawner: async () => spawnResult });
    await expect(provider.generateText({ prompt: "hi", meta })).rejects.toMatchObject({ kind });
  });

  it("uses the selected model for AEO and records exactly one ledger row", async () => {
    const ledger = new MemoryLedgerSink();
    const llm = new GeminiProvider({ ledger, model: "gemini-test", spawner: async () => result({ stdout: '{"response":" result "}' }) });
    const engine = subscriptionAnswerEngine("gemini", llm);
    expect(await engine.ask("q", { purpose: "aeo_probe" })).toMatchObject({ engineFamily: "google", model: "gemini-test", answer: "result" });
    expect(ledger.entries).toHaveLength(1);
  });

  it("supports scalar structured output and union schemas", () => {
    expect(structuredOutputInstruction("status", z.boolean())).toContain("only a JSON value");
    expect(parseStructuredText("false", z.union([z.boolean(), z.null()]))).toEqual({ ok: true, data: false });
    expect(parseStructuredText('```json\n"quoted"\n```', z.string())).toEqual({ ok: true, data: "quoted" });
    expect(parseStructuredText("null", z.null())).toEqual({ ok: true, data: null });
  });
});

describe("subprocess boundaries", () => {
  it("removes application secrets from the child environment", () => {
    const input = { HOME: "/h", PATH: "/bin", GEMINI_API_KEY: "cli-login", DATABASE_URL: "secret", GITHUB_TOKEN: "secret", CONTENT_REFRESH_ENCRYPTION_KEY: "secret" };
    expect(cliEnvironment(input)).toEqual({ HOME: "/h", PATH: "/bin", GEMINI_API_KEY: "cli-login" });
    expect(input.DATABASE_URL).toBe("secret");
  });

  it("stops an active process on cancellation", async () => {
    const controller = new AbortController();
    const running = nodeSpawner({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"], env: process.env, stdin: "", timeoutMs: 30_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(running).rejects.toThrow(/cancelled/);
  });

  it("rejects a queued cancellation before the current request releases its slot", async () => {
    const limit = pLimit(1);
    const controller = new AbortController();
    let release!: () => void;
    const first = limit(() => new Promise<void>(resolve => { release = resolve; }));
    let ran = false;
    const queued = runLimited(limit, controller.signal, async () => { ran = true; });
    controller.abort();
    await expect(queued).rejects.toThrow(/cancelled/);
    release();
    await first;
    await limit(async () => {});
    expect(ran).toBe(false);
  });

  it("caps output from a misconfigured executable", async () => {
    await expect(nodeSpawner({
      command: process.execPath, args: ["-e", "process.stdout.write(Buffer.alloc(9 * 1024 * 1024));"],
      env: process.env, stdin: "", timeoutMs: 10_000,
    })).rejects.toThrow(/capture limit/);
  });
});
