import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicEngine,
  AnthropicProvider,
  ClaudeCliEngine,
  CliProvider,
  CodexCliEngine,
  MockAnswerEngine,
  MockProvider,
  createAnswerEngines,
  createLlmProvider,
  describeProviderSelection,
  selectProvider,
} from "./index.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("selectProvider", () => {
  const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;

  it("auto-selects anthropic only when ANTHROPIC_API_KEY is set", () => {
    expect(selectProvider({}, { ...live, ANTHROPIC_API_KEY: "sk-test" }).provider).toBe("anthropic");
    expect(selectProvider({}, live)).toEqual({ provider: "cli", reason: "ANTHROPIC_API_KEY is not set" });
    expect(selectProvider({}, { ...live, ANTHROPIC_API_KEY: "  " }).provider).toBe("cli");
  });

  it("LLM_PROVIDER forces the provider and beats `prefer`", () => {
    expect(selectProvider({}, { ...live, ANTHROPIC_API_KEY: "sk", LLM_PROVIDER: "cli" }).provider).toBe("cli");
    expect(selectProvider({}, { ...live, LLM_PROVIDER: "anthropic" }).provider).toBe("anthropic");
    expect(selectProvider({ prefer: "anthropic" }, { ...live, ANTHROPIC_API_KEY: "sk", LLM_PROVIDER: "CLI" }).provider).toBe("cli");
    expect(() => selectProvider({}, { ...live, LLM_PROVIDER: "unsupported" })).toThrow(/Unknown LLM_PROVIDER/);
  });

  it("honours `prefer`, but anthropic still needs a key", () => {
    expect(selectProvider({ prefer: "cli" }, { ...live, ANTHROPIC_API_KEY: "sk" }).provider).toBe("cli");
    expect(selectProvider({ prefer: "anthropic" }, { ...live, ANTHROPIC_API_KEY: "sk" }).provider).toBe("anthropic");
    expect(selectProvider({ prefer: "anthropic" }, live)).toEqual({
      provider: "cli",
      reason: "prefer=anthropic but ANTHROPIC_API_KEY is not set",
    });
  });

  it("allows LLM_PROVIDER=mock only in a test environment", () => {
    expect(() => selectProvider({}, { ...live, LLM_PROVIDER: "mock" })).toThrow(/test-only/);
    expect(selectProvider({}, { NODE_ENV: "test", LLM_PROVIDER: "mock" }).provider).toBe("mock");
    expect(selectProvider({}, { VITEST: "true", LLM_PROVIDER: "mock" }).provider).toBe("mock");
  });
});

describe("createLlmProvider", () => {
  it("builds the selected provider from process.env", () => {
    vi.stubEnv("LLM_PROVIDER", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(createLlmProvider()).toBeInstanceOf(CliProvider);

    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-used");
    expect(createLlmProvider()).toBeInstanceOf(AnthropicProvider);
    expect(createLlmProvider({ prefer: "cli" })).toBeInstanceOf(CliProvider);

    vi.stubEnv("LLM_PROVIDER", "mock");
    expect(createLlmProvider()).toBeInstanceOf(MockProvider);
  });

  it("refuses mock outside tests", () => {
    vi.stubEnv("LLM_PROVIDER", "mock");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    expect(() => createLlmProvider()).toThrow(/test-only/);
  });
});

describe("createAnswerEngines", () => {
  it("CLI: engine_a = Claude sonnet, engine_b = Codex with haiku fallback", () => {
    vi.stubEnv("LLM_PROVIDER", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const [a, b, ...rest] = createAnswerEngines();
    expect(rest).toHaveLength(0);
    expect(a).toBeInstanceOf(ClaudeCliEngine);
    expect(a).toMatchObject({ slot: "engine_a", persona: "claude-sonnet answer engine", model: "sonnet" });
    expect(b).toBeInstanceOf(CodexCliEngine);
    expect(b).toMatchObject({ slot: "engine_b", persona: "gpt answer engine" });
  });

  it("API key: SDK engine_a, codex engine_b", () => {
    vi.stubEnv("LLM_PROVIDER", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-used");
    const [a, b] = createAnswerEngines();
    expect(a).toBeInstanceOf(AnthropicEngine);
    expect(b).toBeInstanceOf(CodexCliEngine);
  });

  it("mock in tests", () => {
    vi.stubEnv("LLM_PROVIDER", "mock");
    expect(createAnswerEngines().every((e) => e instanceof MockAnswerEngine)).toBe(true);
  });
});

describe("describeProviderSelection", () => {
  it("summarises the choice and never throws", () => {
    const cli = describeProviderSelection({}, { NODE_ENV: "production", PATH: "" });
    expect(cli).toContain("LLM provider: cli");
    expect(cli).toContain("because ANTHROPIC_API_KEY is not set");
    expect(cli).toContain("engine_b=codex-cli [codex not found on PATH: fallback only]");

    const sdk = describeProviderSelection({}, { ANTHROPIC_API_KEY: "sk", LLM_MODEL_FAST: "claude-haiku-x", PATH: "" });
    expect(sdk).toContain("LLM provider: anthropic");
    expect(sdk).toContain("fallback anthropic-sdk:claude-haiku-x");

    expect(describeProviderSelection({}, { NODE_ENV: "production", LLM_PROVIDER: "mock" })).toMatch(/^invalid LLM configuration/);
  });
});

describe.each(["claude", "codex", "gemini"] as const)("explicit %s selection", name => {
  it("uses the selected CLI for inference and its own AEO probe", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "unused");
    vi.stubEnv("LLM_PROVIDER", name);
    expect(createLlmProvider().name).toBe(name);
    expect(createAnswerEngines()).toMatchObject([{ slot: "engine_a", persona: `${name} answer engine` }]);
    expect(describeProviderSelection()).toContain(`engine_a=${name}-cli`);
  });
});
