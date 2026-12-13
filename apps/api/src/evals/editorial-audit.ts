/** Offline only. No model calls, network, or database. Raw inputs stay unchanged. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recheckClaimEvidence } from "@maintouch/shared";
import { hunkEligibility } from "../feedback/eligibility.js";
import type { GoldenRun, GoldenSet } from "./golden.js";

export const auditRoot = fileURLToPath(new URL("../../../../evals/editorial-audit/", import.meta.url));
export const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

interface Manifest {
  protocol: string;
  commit: string;
  files: Record<string, string>;
  sources: { key: string; url: string; savedUtc: string; contentHash: string; markdownSha256: string }[];
}

export function loadCases(dir = auditRoot) {
  const raw = readFileSync(join(dir, "manifest.json"));
  const manifest: Manifest = JSON.parse(raw.toString());
  for (const [file, hash] of Object.entries(manifest.files)) {
    if (sha(readFileSync(join(dir, "..", file))) !== hash) throw new Error(`Input changed: ${file}`);
  }
  const sources = new Map(manifest.sources.map(s => [s.url, s]));
  const rows = [1, 2].flatMap(round => {
    const input: GoldenSet = JSON.parse(readFileSync(join(dir, "..", "rounds", `round-${round}`, "golden-set.json"), "utf8"));
    return input.runs.flatMap((run: GoldenRun) => {
      if (sources.get(run.page.url)?.contentHash !== run.page.baseContentHash) throw new Error("Base snapshot mismatch");
      return run.hunks.map((edit, index) => {
        const claims = run.claims.filter(c => c.hunkIndex === index);
        if (claims.some(c => c.hunkId !== edit.id)) throw new Error("Wrong edit for claim");
        return { order: sha(`${manifest.protocol}/${edit.id}`), round, run, edit, index, claims };
      });
    });
  });
  if (rows.length !== 43 || new Set(rows.map(r => r.edit.id)).size !== 43) throw new Error("Expected 43 distinct edits");
  const cases = rows.sort((a, b) => a.order < b.order ? -1 : 1).map((row, i) => ({ ...row, code: `E${String(i + 1).padStart(2, "0")}` }));
  return { manifest, hash: sha(raw), sources, cases };
}

export type AuditCase = ReturnType<typeof loadCases>["cases"][number];

/** Deliberately omit the recommendation, risk, checks, round, identifiers and explanations. */
export function maskedCases(input = loadCases()) {
  return input.cases.map(({ code, run, edit, claims }) => ({
    code, page: run.page.url, section: edit.sectionHeading, original: edit.originalText, proposed: edit.proposedText,
    cited: edit.citedUrls, quotes: claims.filter(c => c.evidenceSnippet).map(c => ({ source: c.sourceUrl, text: c.evidenceSnippet })),
  }));
}

type Decision = "keep" | "revise" | "hold" | "uncertain";
type Evidence = "supported" | "unsupported" | "neutral" | "uncertain";
type Benefit = "useful" | "mixed" | "weak";
interface Label {
  code: string;
  decision: Decision;
  evidence: Evidence;
  benefit: Benefit;
  issue: string;
  fragment: string;
  sources: string;
  reason: string;
}

const lockHash = "6a8f7b62ea862d70101ef746dd086d0ff091306e4015c6cf126d4bd63866386e";

function readLabels(dir: string) {
  const raw = readFileSync(join(dir, "lock.json"));
  if (sha(raw) !== lockHash) throw new Error("The locked file list changed.");
  const lock: Record<string, string> = JSON.parse(raw.toString());
  for (const [file, hash] of Object.entries(lock)) {
    if (sha(readFileSync(join(dir, file))) !== hash) throw new Error(`Locked file changed: ${file}`);
  }
  return table<Label>(join(dir, "labels.tsv"));
}

export function replay(item: AuditCase) {
  const { run, edit, index, claims } = item;
  if (edit.reviewStatus !== "pending" || run.page.snapshotChangedSinceRun) throw new Error("Expected pending edits with matching snapshots");
  if (edit.invariantsPassed !== !edit.invariantViolations.length) throw new Error("Inconsistent stored invariants");
  const verdict = run.eval?.judge.hunkVerdicts.find(v => v.hunkIndex === index) ?? null;
  const current = recheckClaimEvidence(edit, index, claims, run.page.url);
  const gate = (checked: typeof current) => hunkEligibility({
    invariantFailures: edit.invariantViolations, claims: checked, verdict,
  });
  return { before: gate(claims), after: gate(current), verdict, current };
}

export function audit(dir = auditRoot) {
  const labels = readLabels(dir);
  const { cases, sources } = loadCases(dir);
  if (labels.length !== cases.length) throw new Error("Missing decisions");
  return cases.map((item, i) => {
    const label = labels[i]!;
    if (label.code !== item.code || !item.edit.proposedText.includes(label.fragment)) throw new Error(`Misaligned label: ${label.code}`);
    return { ...item, ...replay(item), label, page: sources.get(item.run.page.url)!.key };
  });
}
export type AuditRow = ReturnType<typeof audit>[number];

export function snapshot(row: AuditRow) {
  return {
    code: row.code, round: row.round, edit: row.index + 1, page: row.page,
    before: row.before.eligible, after: row.after.eligible, judge: row.verdict?.verdict ?? "missing",
    warnings: row.current.flatMap((claim, index) => {
      if (claim.status === "verified") return [];
      const original = row.claims[index];
      const change = !original ? "added" : original.status === "verified" ? "downgraded" : "saved";
      return [{ claim: index + 1, change, status: claim.status, text: claim.claim, reason: claim.reasoning.split(" Verifier said:")[0] ?? "" }];
    }),
  };
}

export type Observation = ReturnType<typeof snapshot>;
interface WarningNote { code: string; claim: string; category: string; explanation: string }
interface Coverage { code: string; claim: string; finding: string; note: string }

function table<T>(path: string): T[] {
  const [header, ...lines] = readFileSync(path, "utf8").trimEnd().split("\n");
  const keys = header!.split("\t");
  return lines.map(line => {
    const values = line.split("\t");
    if (keys.length !== values.length) throw new Error(`Incomplete row in ${path}`);
    return Object.fromEntries(keys.map((key, i) => [key, values[i]])) as T;
  });
}

/** Pair the post-review notes with the frozen run, never silently with a future checker. */
export function reviewed(dir = auditRoot) {
  const rows = audit(dir);
  const baseline: Observation[] = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
  const warnings = table<WarningNote>(join(dir, "warnings.tsv"));
  const coverage = table<Coverage>(join(dir, "coverage.tsv"));
  const recorded = baseline.flatMap(r => r.warnings.map(w => `${r.code}/${w.claim}`));
  if (baseline.length !== rows.length || warnings.length !== recorded.length ||
      warnings.some((w, i) => recorded[i] !== `${w.code}/${w.claim}`)) throw new Error("Warning annotations are misaligned");
  if (coverage.map(c => c.code).join() !== rows.filter(r => r.label.evidence === "unsupported").map(r => r.code).join()) {
    throw new Error("Coverage annotations are misaligned");
  }
  return rows.map((row, i) => {
    const saved = baseline[i]!;
    if (saved.code !== row.code || saved.round !== row.round || saved.edit !== row.index + 1 || saved.page !== row.page) {
      throw new Error("Snapshot is misaligned");
    }
    const notes = warnings.filter(w => w.code === row.code);
    const finding = coverage.find(c => c.code === row.code);
    const drift = JSON.stringify(snapshot(row)) !== JSON.stringify(saved);
    return { ...row, saved, notes, finding, drift };
  });
}

export type Reviewed = ReturnType<typeof reviewed>[number];
export function summarize(rows: Reviewed[]) {
  const flagged = rows.filter(r => r.label.evidence === "unsupported");
  const current = rows.filter(r => r.saved.after);
  const before = rows.filter(r => r.saved.before);
  const warnings = rows.flatMap(r => r.saved.warnings.map((w, i) => ({ ...w, ...r.notes[i]! })));
  const added = warnings.filter(w => w.change !== "saved");
  const tally = (list: string[]) => Object.fromEntries([...new Set(list)].sort().map(key => [key, list.filter(x => x === key).length]));
  return {
    edits: rows.length, pages: new Set(rows.map(r => r.page)).size,
    decisions: tally(rows.map(r => r.label.decision)), benefit: tally(rows.map(r => r.label.benefit)),
    savedPasses: before.length, replayPasses: current.length, unsupported: flagged.length,
    riskyBefore: flagged.filter(r => r.saved.before).map(r => r.code),
    riskyAfter: flagged.filter(r => r.saved.after).map(r => r.code),
    keepsBlocked: rows.filter(r => r.label.decision === "keep" && !r.saved.after).map(r => r.code),
    transitions: rows.filter(r => r.saved.after !== r.saved.before).map(r => r.code),
    coverage: tally(flagged.map(r => r.finding!.finding)), warnings: warnings.length,
    extra: tally(added.map(w => w.category)), drift: rows.filter(r => r.drift).map(r => r.code),
  };
}
