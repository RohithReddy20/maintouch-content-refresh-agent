import { describe, expect, it, vi } from "vitest";
import { checkProviderReadiness } from "./readiness.js";
import type { Spawner, SpawnResult } from "./subprocess.js";

const result = (stdout: string, stderr = "", exitCode = 0): SpawnResult => ({
  exitCode, stdout, stderr, signal: null, durationMs: 1, timedOut: false,
});

describe("provider readiness", () => {
  it("checks the selected executable and leaves Gemini login explicitly unverified", async () => {
    const spawn = vi.fn<Spawner>();
    expect(await checkProviderReadiness("gemini", { PATH: "" }, spawn)).toMatchObject({ status: "unavailable", executableAvailable: false });
    expect(await checkProviderReadiness("gemini", { GEMINI_CLI_BIN: process.execPath }, spawn)).toMatchObject({ status: "unverified", executableAvailable: true, authentication: "unknown" });
    expect(await checkProviderReadiness("gemini", { GEMINI_CLI_BIN: process.cwd() }, spawn)).toMatchObject({ status: "unavailable" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("runs only a local Claude login check and discards all account data", async () => {
    const spawn = vi.fn<Spawner>().mockResolvedValue(result('{"loggedIn":true,"email":"private@example.test","accountUuid":"secret"}'));
    const readiness = await checkProviderReadiness("claude", { CLAUDE_CLI_BIN: process.execPath }, spawn);
    expect(readiness).toMatchObject({ status: "ready", authentication: "configured" });
    expect(JSON.stringify(readiness)).not.toMatch(/private@example|secret/);
    expect(spawn.mock.calls[0]![0].args).toEqual(["auth", "status", "--json"]);
  });

  it("distinguishes a missing login from an unrecognized or timed-out check", async () => {
    const env = { CODEX_CLI_BIN: process.execPath };
    const spawn = vi.fn<Spawner>().mockResolvedValueOnce(result("", "Not logged in", 1)).mockResolvedValueOnce(result("", "Unknown flag", 1)).mockResolvedValueOnce({ ...result(""), timedOut: true });
    expect((await checkProviderReadiness("codex", env, spawn)).authentication).toBe("missing");
    expect((await checkProviderReadiness("codex", env, spawn)).status).toBe("unverified");
    expect((await checkProviderReadiness("codex", env, spawn)).status).toBe("unverified");
    expect(spawn.mock.calls[0]![0].args).toEqual(["login", "status"]);
  });

  it("does not validate API keys or leak their values", async () => {
    expect((await checkProviderReadiness("anthropic", {})).status).toBe("unavailable");
    const checked = await checkProviderReadiness("anthropic", { ANTHROPIC_API_KEY: "secret" });
    expect(checked).toMatchObject({ status: "unverified", authentication: "configured" });
    expect(JSON.stringify(checked)).not.toContain("secret");
  });
});
