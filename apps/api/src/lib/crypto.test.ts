import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);
const root = new URL("../..", import.meta.url);
const moduleUrl = new URL("./crypto.ts", import.meta.url).href;

async function child(directory: string, expression: string, extra: Record<string, string> = {}) {
  const env = { ...process.env, CONTENT_REFRESH_DATA_DIR: directory, CONTENT_REFRESH_ENCRYPTION_KEY: "", MAINTOUCH_ENCRYPTION_KEY: "", ...extra };
  const { stdout } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import {encryptSecret,decryptSecret,DATA_DIR} from ${JSON.stringify(moduleUrl)}; ${expression}`], { cwd: root, env, timeout: 15_000 });
  return stdout.trim();
}

describe("shared secret storage", () => {
  it("concurrent worker starts keep one complete key and can decrypt each other's tokens", async () => {
    const directory = await mkdtemp(join(tmpdir(), "content-refresh-key-test-"));
    try {
      const tokens = await Promise.all(Array.from({ length: 6 }, (_, i) => child(directory, `console.log(encryptSecret("worker-${i}"))`)));
      const plaintexts = await child(directory, `console.log(JSON.stringify(${JSON.stringify(tokens)}.map(decryptSecret)))`);
      expect(JSON.parse(plaintexts)).toEqual(Array.from({ length: 6 }, (_, i) => `worker-${i}`));
      const key = await readFile(join(directory, "secrets", "encryption.key"), "utf8");
      expect(Buffer.from(key.trim(), "base64")).toHaveLength(32);
      expect(await readdir(join(directory, "secrets"))).toEqual(["encryption.key"]);
      if (process.platform !== "win32") expect((await stat(join(directory, "secrets", "encryption.key"))).mode & 0o777).toBe(0o600);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 20_000);

  it("preserves the legacy key and accepts the neutral environment name", async () => {
    const directory = await mkdtemp(join(tmpdir(), "content-refresh-key-test-"));
    const key = Buffer.alloc(32, 7).toString("base64");
    try {
      const encrypted = await child(directory, 'console.log(encryptSecret("existing account"))', { MAINTOUCH_ENCRYPTION_KEY: key });
      expect(await child(directory, `console.log(decryptSecret(${JSON.stringify(encrypted)}))`, { CONTENT_REFRESH_ENCRYPTION_KEY: key })).toBe("existing account");
      expect(await readdir(directory)).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("refuses a corrupt saved key instead of replacing it and losing encrypted data", async () => {
    const directory = await mkdtemp(join(tmpdir(), "content-refresh-key-test-"));
    try {
      await mkdir(join(directory, "secrets"));
      await writeFile(join(directory, "secrets", "encryption.key"), "broken");
      await expect(child(directory, 'console.log(encryptSecret("test"))')).rejects.toThrow(/saved encryption key is invalid/);
      expect(await readFile(join(directory, "secrets", "encryption.key"), "utf8")).toBe("broken");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
