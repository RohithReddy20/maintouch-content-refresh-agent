import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const read = filename => readFileSync(join(import.meta.dirname, filename), "utf8");
const hashes = new Map(read("SHA256SUMS").trim().split("\n").map(row => row.split("  ").reverse()));
export function frozen(filename) {
  const data = read(filename);
  assert.equal(createHash("sha256").update(data).digest("hex"), hashes.get(filename), filename + " changed");
  return JSON.parse(data);
}
