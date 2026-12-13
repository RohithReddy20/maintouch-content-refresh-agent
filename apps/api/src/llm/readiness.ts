import { isCommandOnPath } from "./engines.js";
import { claudeChildEnv } from "./cli.js";
import { cliCommand, cliEnvironment, nodeSpawner, type Spawner } from "./subprocess.js";
import type { ProviderName } from "./types.js";

export interface ProviderReadiness {
  provider: ProviderName | null;
  status: "ready" | "unavailable" | "unverified";
  executableAvailable: boolean | null;
  authentication: "configured" | "missing" | "unknown" | "not_required";
  detail: string;
}

/** Inspect installation and local login status. No model turns, network credential checks or credential files. */
export async function checkProviderReadiness(
  provider: ProviderName | null,
  env: NodeJS.ProcessEnv = process.env,
  spawner: Spawner = nodeSpawner,
): Promise<ProviderReadiness> {
  const base = { provider, executableAvailable: null, authentication: "unknown" } as const;
  if (!provider) return { ...base, status: "unavailable", detail: "No model provider is configured for this process." };
  if (provider === "mock") {
    return { ...base, status: "ready", authentication: "not_required", detail: "Test provider." };
  }
  if (provider === "anthropic") {
    const present = Boolean(env.ANTHROPIC_API_KEY?.trim());
    return {
      ...base, status: present ? "unverified" : "unavailable", authentication: present ? "configured" : "missing",
      detail: present ? "API key is configured. Its validity has not been checked." : "Set ANTHROPIC_API_KEY for the SDK or select a local CLI.",
    };
  }
  const cli = provider === "cli" ? "claude" : provider;
  const variable = `${cli.toUpperCase()}_CLI_BIN`;
  const command = cliCommand(cli, env[variable]);
  const executableAvailable = isCommandOnPath(command, env);
  if (!executableAvailable) return {
    ...base, status: "unavailable", executableAvailable, detail: `Install ${cli} for this process or set ${variable} to its executable.`,
  };
  if (cli === "gemini") return {
    ...base, executableAvailable, status: "unverified", detail: "Gemini CLI is installed in this process. Run gemini as the worker user to confirm its login.",
  };
  const result = await spawner({
    command, args: cli === "codex" ? ["login", "status"] : ["auth", "status", "--json"],
    stdin: "", env: cli === "claude" ? claudeChildEnv(env) : cliEnvironment(env), timeoutMs: 2_500,
  }).catch(() => null);
  let signedIn: boolean | undefined;
  if (result && !result.timedOut) {
    if (cli === "claude") {
      try {
        const data: unknown = JSON.parse(result.stdout);
        if (data && typeof data === "object" && "loggedIn" in data && typeof data.loggedIn === "boolean") {
          signedIn = data.loggedIn && result.exitCode === 0;
        }
      } catch { /* Older CLI versions may lack machine-readable auth status. */ }
    } else if (result.exitCode === 0) {
      signedIn = true;
    } else if (/not logged in/i.test(result.stdout + result.stderr)) {
      signedIn = false;
    }
  }
  if (signedIn === undefined) return {
    ...base, executableAvailable, status: "unverified", detail: `The ${cli} executable is installed. Its login status could not be verified.`,
  };
  return {
    ...base, executableAvailable, status: signedIn ? "ready" : "unavailable", authentication: signedIn ? "configured" : "missing",
    detail: signedIn ? `${cli} reports a configured login for this process. Model access and quota are unchecked.` :
      `Sign in on the worker with ${cli === "claude" ? "claude auth login" : "codex login"}.`,
  };
}
