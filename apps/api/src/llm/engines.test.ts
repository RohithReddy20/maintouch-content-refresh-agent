import { existsSync, readdirSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import pLimit from "p-limit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCliRunner, type SpawnRequest, type SpawnResult, type Spawner } from "./cli.js";
import {
  ClaudeCliEngine,
  CodexCliEngine,
  DEFAULT_ANSWER_ENGINE_SYSTEM,
  buildCodexArgs,
  estimateCodexUsage,
  parseCodexOutput,
} from "./engines.js";
import { DailyCallLimitError } from "./call-limit.js";
import { MemoryLedgerSink } from "./ledger.js";
import { estimateTokens } from "./pricing.js";
import type { LlmCallMeta } from "./types.js";

const meta: LlmCallMeta = { purpose: "aeo_probe", workspaceId: null };

/** Real stderr from `codex exec --skip-git-repo-check -c model_reasoning_effort=low -o <file> -` (codex-cli 0.173.0). */
const REAL_CODEX_STDERR = `OpenAI Codex v0.173.0
--------
workdir: /private/tmp/codexprobe
model: gpt-6.2-sol
provider: weave
approval: never
sandbox: read-only
reasoning effort: low
reasoning summaries: none
session id: 01a240bf-538f-7923-aea1-4d2c38e043c0
--------
user
Reply with exactly: ok

warning: loading hooks from both /Users/x/.codex/hooks.json and /Users/x/.codex/config.toml; prefer a single representation for this layer
2026-12-04T11:10:13.079099Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed
hook: SessionStart
hook: SessionStart Completed
The user wants me to reply with exactly "ok".
codex
ok
hook: Stop
hook: Stop Completed
tokens used
29,158
`;

function fakeSpawner(handler: (req: SpawnRequest, index: number) => Partial<SpawnResult> | Promise<Partial<SpawnResult>>) {
  const calls: SpawnRequest[] = [];
  const spawner: Spawner = async (req) => {
    calls.push(req);
    const r = await handler(req, calls.length - 1);
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 50, ...r };
  };
  return { spawner, calls };
}

/** Fake codex that writes `answer` to the -o file like the real CLI. */
function fakeCodex(answer: string | null, extra: Partial<SpawnResult> = {}, onCall?: (req: SpawnRequest) => void) {
  return fakeSpawner((req) => {
    onCall?.(req);
    const outFile = req.args[req.args.indexOf("-o") + 1]!;
    if (answer !== null) writeFileSync(outFile, `${answer}\n`);
    return { stdout: answer ?? "", stderr: REAL_CODEX_STDERR, durationMs: 27_000, ...extra };
  });
}

const claudeHaikuStdout = (text: string) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    total_cost_usd: 0.0004,
    duration_api_ms: 800,
    usage: { input_tokens: 40, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { "claude-haiku-5-5": { inputTokens: 40, outputTokens: 60 } },
  });

function haikuFallback(text = "Haiku fallback answer.") {
  const claude = fakeSpawner(() => ({ stdout: claudeHaikuStdout(text), durationMs: 900 }));
  const engine = new ClaudeCliEngine({
    slot: "engine_b",
    persona: "gpt answer engine",
    model: "haiku",
    runner: new ClaudeCliRunner({ spawner: claude.spawner, limiter: pLimit(4) }),
  });
  return { engine, calls: claude.calls };
}

describe("parseCodexOutput", () => {
  it("reads model, provider, and the tokens-used footer from real stderr", () => {
    expect(parseCodexOutput("ok\n", REAL_CODEX_STDERR)).toEqual({
      model: "gpt-6.2-sol",
      provider: "weave",
      tokensUsed: 29_158,
    });
  });

  it("ignores model lines outside the header (echoed prompt / answer)", () => {
    const stderr = REAL_CODEX_STDERR.replace("Reply with exactly: ok", "model: spoofed-model\ntokens used 5");
    expect(parseCodexOutput("model: also-spoofed\n", stderr).model).toBe("gpt-6.2-sol");
    // footer is the last occurrence
    expect(parseCodexOutput("", stderr).tokensUsed).toBe(29_158);
  });

  it("supports the single-line `tokens used: N` form and missing info", () => {
    expect(parseCodexOutput("", "tokens used: 1,234").tokensUsed).toBe(1234);
    expect(parseCodexOutput("an answer", "some error")).toEqual({ model: null, provider: null, tokensUsed: null });
  });
});

describe("estimateCodexUsage", () => {
  it("attributes reported total minus estimated output to input", () => {
    const u = estimateCodexUsage("prompt", "x".repeat(400), { model: "gpt-6.2-sol", provider: null, tokensUsed: 29_158 }, 10);
    expect(u.outputTokens).toBe(100);
    expect(u.inputTokens).toBe(29_058);
    expect(u.costIsEstimate).toBe(true);
    expect(u.costUsd).toBeCloseTo((29_058 * 1.25 + 100 * 10) / 1e6, 9);
  });

  it("estimates both sides from text when codex reports nothing", () => {
    const u = estimateCodexUsage("p".repeat(80), "a".repeat(40), { model: null, provider: null, tokensUsed: null }, 10);
    expect(u).toMatchObject({ inputTokens: 20, outputTokens: 10, costIsEstimate: true, latencyMs: 10 });
  });
});

describe("CodexCliEngine", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("runs the exact codex invocation in an empty temp dir with the prompt on stdin", async () => {
    vi.stubEnv("CODEX_CLI_MODEL", undefined);
    let cwdContents: string[] | undefined;
    let cwdReal = "";
    const codex = fakeCodex("AEO is optimizing content to be cited by AI answer engines.", {}, (req) => {
      cwdContents = readdirSync(req.cwd!);
      cwdReal = realpathSync(req.cwd!);
    });
    const ledger = new MemoryLedgerSink();
    const engine = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      ledger,
      limiter: pLimit(5),
      spawner: codex.spawner,
      isInstalled: () => true,
      fallback: null,
    });

    const r = await engine.ask("What is AEO?", meta);

    const call = codex.calls[0]!;
    expect(call.command).toBe("codex");
    const outFile = call.args[call.args.indexOf("-o") + 1]!;
    expect(call.args).toEqual(buildCodexArgs(outFile));
    expect(call.args).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-user-config", 'approval_policy="never"', 'permissions.maintouch.filesystem={":root"="deny",":workspace_roots"="read"}']));
    expect(call.stdin).toBe("What is AEO?");
    expect(call.args.join(" ")).not.toContain("What is AEO?");
    expect(cwdReal.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(cwdContents).toEqual([]);
    expect(outFile.startsWith(call.cwd!)).toBe(false);
    expect(existsSync(call.cwd!)).toBe(false); // cleaned up
    expect(existsSync(outFile)).toBe(false);

    expect(r).toMatchObject({
      answer: "AEO is optimizing content to be cited by AI answer engines.",
      engine: "codex-cli:gpt-6.2-sol",
      engineFamily: "openai",
      model: "gpt-6.2-sol",
    });
    expect(r.fallbackFrom).toBeUndefined();
    expect(r.usage.costIsEstimate).toBe(true);
    expect(r.usage.outputTokens).toBe(estimateTokens(r.answer));
    expect(r.usage.inputTokens).toBe(29_158 - r.usage.outputTokens);
    expect(r.usage.latencyMs).toBe(27_000);
    expect(ledger.entries).toEqual([
      expect.objectContaining({ success: true, provider: "cli", engine: "codex-cli:gpt-6.2-sol", model: "gpt-6.2-sol" }),
    ]);
  });

  it("does not spend another slot on a blocked fallback or count the refusal as a call", async () => {
    const codex = fakeCodex(null, { exitCode: 1 });
    const fb = haikuFallback();
    const sink = new MemoryLedgerSink();
    let used = 0;
    const ledger = { record: sink.record.bind(sink), reserve: async () => { if (used++ > 0) throw new DailyCallLimitError(); } };
    const engine = new CodexCliEngine({ slot: "engine_b", persona: "answer", ledger, spawner: codex.spawner,
      isInstalled: () => true, fallback: fb.engine });
    await expect(engine.ask("test", meta)).rejects.toMatchObject({ retryable: false });
    expect(codex.calls).toHaveLength(1);
    expect(fb.calls).toHaveLength(0);
    expect(sink.entries).toHaveLength(1);
  });

  it("falls back to Claude haiku when codex exits non-zero, recording both attempts", async () => {
    const codex = fakeCodex(null, { exitCode: 1, stderr: `${REAL_CODEX_STDERR}\nError: stream disconnected before completion` });
    const fb = haikuFallback();
    const ledger = new MemoryLedgerSink();
    const engine = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      ledger,
      limiter: pLimit(5),
      spawner: codex.spawner,
      isInstalled: () => true,
      fallback: fb.engine,
    });

    const r = await engine.ask("What is AEO?", meta);

    expect(r).toMatchObject({
      answer: "Haiku fallback answer.",
      engine: "claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)",
      engineFamily: "anthropic",
      model: "claude-haiku-5-5",
      fallbackFrom: "codex-cli",
      usage: { costUsd: 0.0004, costIsEstimate: false },
    });
    const claudeCall = fb.calls[0]!;
    expect(claudeCall.args[claudeCall.args.indexOf("--model") + 1]).toBe("haiku");
    expect(claudeCall.args.at(-2)).toBe("--system-prompt-file");
    expect(claudeCall.stdin).toBe("What is AEO?");

    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries[0]).toMatchObject({ success: false, engine: "codex-cli:gpt-6.2-sol", model: "gpt-6.2-sol" });
    expect(ledger.entries[0]!.error).toContain("exited with code 1");
    expect(ledger.entries[0]!.error).toContain("stream disconnected");
    expect(ledger.entries[1]).toMatchObject({
      success: true,
      provider: "cli",
      engine: "claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)",
    });
  });

  it("falls back on timeout and on an empty answer file", async () => {
    for (const codex of [
      fakeCodex(null, { timedOut: true, exitCode: null, signal: "SIGTERM" }),
      fakeCodex(null, { exitCode: 0 }),
    ]) {
      const ledger = new MemoryLedgerSink();
      const engine = new CodexCliEngine({
        slot: "engine_b",
        persona: "gpt answer engine",
        ledger,
        limiter: pLimit(5),
        spawner: codex.spawner,
        isInstalled: () => true,
        fallback: haikuFallback().engine,
      });
      const r = await engine.ask("q", meta);
      expect(r.fallbackFrom).toBe("codex-cli");
      expect(ledger.entries.map((e) => e.success)).toEqual([false, true]);
    }
  });

  it("goes straight to the fallback when codex is not installed", async () => {
    const codex = fakeCodex("never");
    const ledger = new MemoryLedgerSink();
    const engine = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      ledger,
      limiter: pLimit(5),
      spawner: codex.spawner,
      isInstalled: () => false,
      fallback: haikuFallback().engine,
    });
    const r = await engine.ask("q", meta);
    expect(codex.calls).toHaveLength(0);
    expect(r.engine).toBe("claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)");
    expect(ledger.entries).toHaveLength(1);
  });

  it("rethrows (after recording) when there is no fallback, or the fallback also fails", async () => {
    const ledger = new MemoryLedgerSink();
    const noFallback = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      ledger,
      limiter: pLimit(5),
      spawner: fakeCodex(null, { exitCode: 3 }).spawner,
      isInstalled: () => true,
      fallback: null,
    });
    await expect(noFallback.ask("q", meta)).rejects.toMatchObject({ kind: "process" });
    expect(ledger.entries).toEqual([expect.objectContaining({ success: false })]);

    const ledger2 = new MemoryLedgerSink();
    const brokenClaude = fakeSpawner(() => ({ exitCode: 1, stderr: "not logged in" }));
    const failingFallback = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      ledger: ledger2,
      limiter: pLimit(5),
      spawner: fakeCodex(null, { exitCode: 3 }).spawner,
      isInstalled: () => true,
      fallback: new ClaudeCliEngine({
        slot: "engine_b",
        persona: "gpt answer engine",
        model: "haiku",
        runner: new ClaudeCliRunner({ spawner: brokenClaude.spawner, limiter: pLimit(1) }),
      }),
    });
    await expect(failingFallback.ask("q", meta)).rejects.toMatchObject({ message: expect.stringContaining("claude auth login") });
    expect(ledger2.entries.map((e) => [e.success, e.engine])).toEqual([
      [false, "codex-cli:gpt-6.2-sol"],
      [false, "claude-cli:haiku"],
    ]);
  });

  it("does not deadlock when every AEO slot is busy and codex falls back", async () => {
    const limiter = pLimit(1);
    const engine = new CodexCliEngine({
      slot: "engine_b",
      persona: "gpt answer engine",
      limiter,
      spawner: fakeCodex(null, { exitCode: 1 }).spawner,
      isInstalled: () => true,
      fallback: haikuFallback().engine,
    });
    const results = await Promise.all([engine.ask("a", meta), engine.ask("b", meta)]);
    expect(results.every((r) => r.fallbackFrom === "codex-cli")).toBe(true);
  });
});

describe("ClaudeCliEngine", () => {
  it("answers with the neutral system prompt and reports the concrete model", async () => {
    let systemText = "";
    const claude = fakeSpawner(req => {
      systemText = readFileSync(req.args.at(-1)!, "utf8");
      return { stdout: JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "  An answer.  ",
        total_cost_usd: 0.01,
        usage: { input_tokens: 5, output_tokens: 5 },
        modelUsage: { "claude-sonnet-5-5": {} },
      }) };
    });
    const ledger = new MemoryLedgerSink();
    const engine = new ClaudeCliEngine({
      slot: "engine_a",
      persona: "claude-sonnet answer engine",
      model: "sonnet",
      ledger,
      limiter: pLimit(5),
      runner: new ClaudeCliRunner({ spawner: claude.spawner, limiter: pLimit(4) }),
    });
    const r = await engine.ask("q", meta);
    expect(engine.slot).toBe("engine_a");
    expect(engine.persona).toBe("claude-sonnet answer engine");
    expect(r).toMatchObject({
      answer: "An answer.",
      engine: "claude-cli:sonnet(claude-sonnet-5-5)",
      engineFamily: "anthropic",
      model: "claude-sonnet-5-5",
    });
    expect(systemText).toBe(DEFAULT_ANSWER_ENGINE_SYSTEM);
    expect(ledger.entries).toEqual([expect.objectContaining({ success: true, meta })]);
  });

  it("is limited by the shared AEO limiter", async () => {
    let inFlight = 0;
    let max = 0;
    const claude = fakeSpawner(async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { stdout: claudeHaikuStdout("x") };
    });
    const limiter = pLimit(2);
    const mk = () =>
      new ClaudeCliEngine({
        slot: "s",
        persona: "p",
        model: "haiku",
        limiter,
        runner: new ClaudeCliRunner({ spawner: claude.spawner, limiter: pLimit(10) }),
      });
    const [e1, e2] = [mk(), mk()];
    await Promise.all([e1, e2, e1, e2, e1].map((e) => e.ask("q", meta)));
    expect(max).toBe(2);
  });
});
