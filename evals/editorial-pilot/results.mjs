/** Read one returned packet locally. Report choices without grading the editor or printing private notes. */
import { readFileSync } from "node:fs";
import { articles, choices, format, noteLimit } from "./paired.mjs";

function fields(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function complete(pass) {
  return fields(pass, ["decision", "note"]) && choices.includes(pass.decision)
    && typeof pass.note === "string" && pass.note.length <= noteLimit;
}

function summarize(data) {
  if (!fields(data, ["packet", "schemaVersion", "articles"]) ||
      data.packet !== format.packet || data.schemaVersion !== format.schemaVersion) {
    throw new Error("Expected the two-pass export from " + format.packet + ". Choose Download both passes.");
  }
  if (!Array.isArray(data.articles) || data.articles.length !== articles.length) {
    throw new Error("The export must contain both articles.");
  }
  const lines = [];
  let changed = 0;
  for (const [index, article] of articles.entries()) {
    const row = data.articles[index];
    if (!fields(row, ["title", "first", "second", "comparisonsOpened"]) || row.title !== article.title) {
      throw new Error("Unexpected article or fields at position " + (index + 1) + ".");
    }
    if (!complete(row.first) || !complete(row.second)) {
      throw new Error(article.name + " requires a valid decision and note field for each pass.");
    }
    const count = row.comparisonsOpened;
    if (!Number.isInteger(count) || count < 0 || count > article.matches.length) {
      throw new Error("Invalid comparison count for " + article.name + ".");
    }
    if (row.first.decision !== row.second.decision) changed++;
    const notes = [row.first, row.second].filter(pass => pass.note.trim()).length;
    lines.push(`${article.name} · ${row.first.decision} → ${row.second.decision} · ${notes} of 2 notes supplied` +
      (article.matches.length ? ` · ${count} of ${article.matches.length} comparisons opened` : ""));
  }
  return [...lines, `Decisions changed on ${changed} of ${articles.length} articles.`].join("\n");
}

try {
  if (process.argv.length !== 3) throw new Error("Usage: pnpm pilot:results path/to/editorial-comparison.json");
  const data = JSON.parse(readFileSync(process.argv[2], "utf8"));
  console.log(summarize(data));
} catch (error) {
  console.error(error instanceof SyntaxError ? "The file contains invalid JSON." : error.message);
  process.exitCode = 1;
}
