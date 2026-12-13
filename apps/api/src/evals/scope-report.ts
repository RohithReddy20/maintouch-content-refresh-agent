import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditRoot, sha, snapshot, type Reviewed } from "./editorial-audit.js";
import { challenge } from "./scope-challenge.js";

type Misses = Record<string, Record<"review" | "pass", string[]>>;

export function challengeResults() {
  const stored: { casesSha256: string; initialMismatches: Misses; firstRevisionMismatches: Misses } =
    JSON.parse(readFileSync(join(auditRoot, "../claim-diagnostics/observations.json"), "utf8"));
  const file = join(auditRoot, "../../apps/api/src/evals/scope-challenge.ts");
  if (sha(readFileSync(file)) !== stored.casesSha256) throw new Error("The diagnostic cases changed. Collect fresh baselines before comparing.");
  const rows = challenge().map(row => {
    const outcome = (data: Misses) => data[row.format]![row.expected].includes(row.name)
      ? row.expected === "pass" ? "review" : "pass"
      : row.expected;
    return { ...row, original: outcome(stored.initialMismatches), first: outcome(stored.firstRevisionMismatches) };
  });
  const plain = rows.filter(row => row.format === "plain");
  const summarize = (subset: typeof rows) => ({
    total: subset.length, original: subset.filter(row => row.original === row.expected).length,
    first: subset.filter(row => row.first === row.expected).length, current: subset.filter(row => row.matches).length,
    falseAlarms: subset.filter(row => !row.matches && row.expected === "pass").length,
    missed: subset.filter(row => !row.matches && row.expected === "review").length,
  });
  return { plain, unique: summarize(plain), formatted: summarize(rows), mismatches: rows.filter(r => !r.matches) };
}

export function comparison(rows: Reviewed[]) {
  const stages = {
    saved: (r: Reviewed) => r.saved.before,
    frozen: (r: Reviewed) => r.saved.after,
    current: (r: Reviewed) => r.after.eligible,
  };
  const codes = (items: Reviewed[]) => items.map(r => r.code);
  const report = (pass: (r: Reviewed) => boolean) => ({
    eligible: rows.filter(pass).length,
    unsupported: codes(rows.filter(r => r.label.evidence === "unsupported" && pass(r))),
    blockedKeeps: codes(rows.filter(r => r.label.decision === "keep" && !pass(r))),
    uncertainPasses: codes(rows.filter(r => r.label.decision === "uncertain" && pass(r))),
    editorialRevisions: codes(rows.filter(r => r.label.decision === "revise" && r.label.evidence !== "unsupported" && pass(r))),
  });
  return {
    saved: report(stages.saved), frozen: report(stages.frozen), current: report(stages.current),
    decisionChanges: codes(rows.filter(r => r.saved.after !== r.after.eligible)),
    changedChecksOnly: codes(rows.filter(r => r.drift && r.saved.after === r.after.eligible)),
    currentWarnings: rows.reduce((sum, r) => sum + snapshot(r).warnings.length, 0),
  };
}
