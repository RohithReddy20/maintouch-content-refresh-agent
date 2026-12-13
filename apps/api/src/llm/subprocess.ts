import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface SpawnRequest {
  command: string;
  args: string[];
  stdin: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SpawnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** An explicit relative path must be resolved before switching to an isolated working directory. */
export function cliCommand(provider: string, configured?: string): string {
  const command = configured?.trim() || provider;
  return !isAbsolute(command) && /[\\/]/.test(command) ? resolve(command) : command;
}

/** The CLI owns its authentication. Only the app needs the CMS, database and integration secrets. */
export function cliEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.keys(env)) {
    if (/^(?:DATABASE_URL|PGPASSWORD|GITHUB_TOKEN|GH_TOKEN|(?:CONTENT_REFRESH|MAINTOUCH)_ENCRYPTION_KEY|GSC_OAUTH_STATE_SECRET|GOOGLE_CLIENT_SECRET|WEBHOOK_SECRET)$/i.test(name)) {
      delete env[name];
    }
  }
  return env;
}

export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>;

const OUTPUT_LIMIT = 8 * 1024 * 1024;
const KILL_GRACE_MS = 1_000;
const shutdown = new AbortController();
const active = new Set<() => void>();
function cleanupOnExit(): void {
  for (const terminate of active) terminate();
}

export class CliCancelledError extends Error {
  constructor(signal: AbortSignal) {
    super("CLI request was cancelled", { cause: signal.reason });
  }
}

/** Called when the worker starts shutting down. A queued call must not start another subprocess. */
export function cancelLocalCliCalls(): void {
  shutdown.abort(new Error("Worker is shutting down"));
}

function cancellation(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
}

export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const nodeSpawner: Spawner = (req) =>
  new Promise<SpawnResult>((resolve, reject) => {
    const signal = cancellation(req.signal);
    if (signal.aborted) throw new CliCancelledError(signal);
    const started = performance.now();
    const group = process.platform !== "win32";
    const child = spawn(req.command, req.args, {
      cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "pipe"], detached: group,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
      }
    };
    const terminate = () => kill("SIGKILL");
    if (!active.size) process.once("exit", cleanupOnExit);
    active.add(terminate);
    const stop = () => {
      if (killTimer) return;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };
    const abort = () => {
      failure = new CliCancelledError(signal);
      stop();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, req.timeoutMs);
    const collect = (chunks: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= OUTPUT_LIMIT) chunks.push(chunk);
      else if (!failure) {
        failure = new Error("CLI output exceeded the 8 MiB capture limit");
        stop();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", (err) => { failure = err; });
    child.on("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        // A wrapper may close its pipes while a descendant ignores SIGTERM.
        if (group) kill("SIGKILL");
      }
      active.delete(terminate);
      if (!active.size) process.off("exit", cleanupOnExit);
      signal.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      resolve({
        exitCode, signal: exitSignal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut, durationMs: Math.round(performance.now() - started),
      });
    });
    signal.addEventListener("abort", abort, { once: true });
    // The child may fail before reading all input, in which case the exit status carries its error.
    child.stdin.on("error", () => {});
    child.stdin.end(req.stdin);
  });

/** A cancelled queued request returns immediately and never starts a child when its slot opens. */
export function runLimited<T>(
  limit: <R>(fn: () => Promise<R>) => Promise<R>, signal: AbortSignal | undefined, fn: () => Promise<T>,
): Promise<T> {
  const stopSignal = cancellation(signal);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new CliCancelledError(stopSignal));
    if (stopSignal.aborted) return abort();
    stopSignal.addEventListener("abort", abort, { once: true });
    limit(async () => {
      stopSignal.removeEventListener("abort", abort);
      if (stopSignal.aborted) throw new CliCancelledError(stopSignal);
      return fn();
    }).then(resolve, reject);
  });
}
