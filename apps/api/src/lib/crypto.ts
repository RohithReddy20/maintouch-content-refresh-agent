/**
 * Secret-at-rest helpers (GSC OAuth tokens, webhook signing secrets).
 *
 * AES-256-GCM. Key = MAINTOUCH_ENCRYPTION_KEY (base64, 32 bytes) when set; otherwise a random key generated once at
 * `.data/secrets/encryption.key` (mode 0600, git-ignored). Ciphertext format: `v1:<iv b64>:<tag b64>:<data b64>`.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const DATA_DIR = process.env.MAINTOUCH_DATA_DIR ?? path.join(REPO_ROOT, ".data");
const KEY_FILE = path.join(DATA_DIR, "secrets", "encryption.key");

let cachedKey: Buffer | undefined;

function loadKey(): Buffer {
  if (cachedKey) return cachedKey;
  const fromEnv = process.env.MAINTOUCH_ENCRYPTION_KEY;
  if (fromEnv) {
    const key = Buffer.from(fromEnv, "base64");
    if (key.length !== 32) throw new Error("MAINTOUCH_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
    cachedKey = key;
    return key;
  }
  if (existsSync(KEY_FILE)) {
    cachedKey = Buffer.from(readFileSync(KEY_FILE, "utf8").trim(), "base64");
  } else {
    mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    cachedKey = randomBytes(32);
    writeFileSync(KEY_FILE, cachedKey.toString("base64") + "\n", { mode: 0o600 });
  }
  return cachedKey;
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", loadKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

export function decryptSecret(enc: string): string {
  const [v, iv, tag, data] = enc.split(":");
  if (v !== "v1" || !iv || !tag || data === undefined) throw new Error("unrecognised ciphertext format");
  const decipher = createDecipheriv("aes-256-gcm", loadKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

/** Random URL-safe secret (webhook signing secrets, OAuth state nonces). */
export function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
