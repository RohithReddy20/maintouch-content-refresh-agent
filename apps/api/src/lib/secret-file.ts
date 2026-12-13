import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Read an existing secret, or atomically publish a complete new file without overwriting another worker's key. */
export function loadOrCreateSecretFile(file: string, create: () => string): string {
  try { return readFileSync(file, "utf8").trim(); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const candidate = create();
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString("hex")}`;
  writeFileSync(temporary, `${candidate}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, file);
    return candidate;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return readFileSync(file, "utf8").trim();
  } finally { unlinkSync(temporary); }
}
