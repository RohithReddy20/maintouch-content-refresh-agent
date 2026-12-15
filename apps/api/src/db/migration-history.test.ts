import { describe, expect, it } from "vitest";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { compareHistory, migrationsFolder } from "./migration-history.js";

const tables = ["workspaces", "pages", "refresh_runs"];
const local = readMigrationFiles({ migrationsFolder });
const rows = local.map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) }));

describe("application migration history", () => {
  it("accepts each matching prefix, including a fresh install and a complete checkout", () => {
    expect(compareHistory(local, [], []).state).toBe("fresh");
    for (let n = 1; n <= rows.length; n++) {
      expect(compareHistory(local, rows.slice(0, n), tables)).toEqual({
        state: n === rows.length ? "current" : "pending", applied: n, expected: rows.length, issue: null,
      });
    }
  });

  it("identifies a newer database separately from an incomplete or untracked one", () => {
    expect(compareHistory(local.slice(0, -1), rows, tables).state).toBe("newer");
    expect(compareHistory(local, [], ["pages"]).state).toBe("untracked");
    expect(compareHistory(local, rows, ["pages"]).issue).toContain("missing core tables");
  });

  it("refuses gaps, duplicate entries, changed SQL and ambiguous timestamps", () => {
    for (const invalid of [
      rows.filter((_, i) => i !== 1), [...rows, rows.at(-1)!],
      [{ ...rows[0]!, hash: "different" }], [{ ...rows[0]!, created_at: null }],
    ]) {
      expect(compareHistory(local, invalid, tables).state).toBe("diverged");
    }
    expect(compareHistory([...local].reverse(), [], []).state).toBe("diverged");
  });
});
