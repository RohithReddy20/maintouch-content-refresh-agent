/** Rebuild a single offline review file. Only the article, source and proposed wording go to the reader. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const read = filename => readFileSync(join(import.meta.dirname, filename), "utf8");
const hashes = new Map(read("SHA256SUMS").trim().split("\n").map(row => row.split("  ").reverse()));
function frozen(filename) {
  const data = read(filename);
  assert.equal(createHash("sha256").update(data).digest("hex"), hashes.get(filename), filename + " changed");
  return JSON.parse(data);
}
const cases = frozen("cases.json");
const observations = frozen("observations.json");
const text = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const articles = cases.map(({name, title, sections, source, sourceTitle}, index) => {
  const { edits, explanation } = observations.find(row => row.title === title);
  const proposal = edits.length ? edits.map(({ originalText, proposedText }) => {
    assert(sections.some(([, body]) => body.includes(originalText)));
    return `<h3>Original passage</h3><p>${text(originalText)}</p>
      <h3>Proposed replacement</h3><p class="proposed">${text(proposedText)}</p>`;
  }).join("") : `<h3>Keep the article unchanged</h3><p>${text(explanation)}</p>`;
  return `<article ${index ? "hidden" : ""}>
    <header><span>Article 0${index + 1} / 0${cases.length} &nbsp; · &nbsp; ${text(name)}</span>
    <h2 tabindex="-1">${text(title)}</h2></header>
    <div class="columns"><section>${proposal}
    <details><summary>Read the original article</summary>
    ${sections.map(([heading,body],i) => `<h4>${text(heading)}${i === sections.length-1 ? " · Locked" : ""}</h4><p>${text(body)}</p>`).join("")}
    </details></section>
    <aside><h3>${text(sourceTitle)}</h3>${source.map(line => `<p>${text(line)}</p>`).join("")}
    <small>Three facts supplied. No search or AI answer samples.</small></aside></div>
    <fieldset><legend>Would you accept this recommendation?</legend>
    ${["Accept", "Revise", "Reject", "Unsure"].map(choice =>
      `<label><input type="radio" name="choice-${index}" value="${choice}"> ${choice}</label>`).join("")}
    </fieldset>
    <label class="notes">What informed your decision? <small>Optional</small>
      <textarea rows="2" maxlength="4000"></textarea></label>
  </article>`;
}).join("\n");
const page = read("review-template.html").replace("<!--articles-->", () => articles);
if (process.argv.includes("--stdout")) {
  process.stdout.write(page);
} else {
  const folder = resolve(import.meta.dirname, "../../.data/reviews/editorial-pilot");
  mkdirSync(folder, { recursive: true });
  const output = join(folder, "review.html");
  writeFileSync(output, page);
  console.log(output);
}
