import assert from "node:assert/strict";
import { frozen, read } from "./load.mjs";

export const format = { packet: "editorial-pilot-v1", schemaVersion: 1 };
export const choices = ["Accept", "Revise", "Reject", "Unsure"];
export const noteLimit = 4000;

const observations = frozen("observations.json");
const comparisons = JSON.parse(read("comparisons.json"));
export const articles = frozen("cases.json").map(({ name, title, sections, source, sourceTitle }) => {
  const { edits, explanation } = observations.find(row => row.title === title);
  assert(edits.length <= 1);
  const [edit] = edits;
  if (edit) assert(sections.some(([, body]) => body.includes(edit.originalText)));
  // Keep the browser payload on an explicit allowlist. Both quote and claim must be in the locked texts.
  const matches = comparisons.filter(pair => source.includes(pair.quote)).map(({ quote, claim }) => {
    assert(edit?.proposedText.includes(claim));
    return { quote, claim };
  });
  return {
    name, title, sections, source, sourceTitle, explanation, matches,
    edit: edit ? { originalText: edit.originalText, proposedText: edit.proposedText } : null,
  };
});
assert.equal(articles.flatMap(article => article.matches).length, 2);
