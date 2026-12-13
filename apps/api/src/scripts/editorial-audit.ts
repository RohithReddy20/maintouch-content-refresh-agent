/** Rebuild the offline 43-edit report from the repository. No server or DB needed. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { auditRoot, loadCases, maskedCases, reviewed, snapshot, summarize, type Reviewed } from "../evals/editorial-audit.js";
import { comparison, challengeResults } from "../evals/scope-report.js";
import { controls } from "../evals/editorial-controls.js";

const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const output = resolve(auditRoot, "../../.data/reviews/2026-12-13/editorial-audit");
const sourceMap = () => {
  const input = loadCases().manifest.sources;
  const links: typeof input = JSON.parse(readFileSync(join(auditRoot, "links.json"), "utf8"));
  return new Map([...input, ...links].map(s => [s.key, s]));
};

function render(rows: Reviewed[]) {
  const sources = sourceMap();
  const excerpts: Record<string, string> = JSON.parse(readFileSync(join(auditRoot, "excerpts.json"), "utf8"));
  const result = summarize(rows);
  const probes = controls();
  const stages = comparison(rows);
  const challenge = challengeResults();
  const formatResult = (actual: boolean) => actual ? "Pass" : "Review";
  const state = (name: string, passed: boolean) =>
    `<div><small>${name}</small><strong>${formatResult(passed)}</strong></div>`;
  const readable = (s: string) => escape(s.replaceAll("_", " "));
  const evidence = (reference: string) => {
    const [key, range] = reference.split(":") as [string, string];
    const source = sources.get(key)!;
    const [low, high = low] = range.split("-").map(Number);
    const lines = Object.entries(excerpts).filter(([line]) => {
      const [k, n] = line.split(":");
      return k === key && Number(n) >= low! && Number(n) <= high!;
    }).sort(([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
    return `<section><b>${escape(reference)} · ${escape(source.url)}</b><small>Saved ${escape(source.savedUtc)}</small>
      ${lines.map(([id, text]) => `<p><small>${escape(id)}</small> ${escape(text)}</p>`).join("")}</section>`;
  };
  const cards = rows.map(r => {
    const { label: l, saved: s, edit: h, code } = r;
    const now = snapshot(r);
    const risk = l.evidence === "unsupported" && s.after;
    const groups = [risk && "risk", !now.after && l.decision === "keep" && "strict", s.after !== s.before && "changed",
      l.evidence === "unsupported" && "unsupported", l.decision, now.after ? "pass" : "blocked",
      s.warnings.some(w => w.change !== "saved") && "extra", r.drift && "drift", s.after !== now.after && "decision",
      r.drift && s.after === now.after && "checks", now.after && l.evidence === "unsupported" && "remaining",
      now.after && l.decision !== "keep" && "look"].filter(Boolean).join(" ");
    const additions = now.warnings.filter(w => !s.warnings.some(old => old.text === w.text && old.status === w.status && old.reason === w.reason));
    const tags = `${code} · Round ${s.round} · Edit ${s.edit} · ${r.run.page.title}`;
    const proposed = escape(h.proposedText);
    return `<article id="${code}" data-groups="${groups}" data-page="${s.page}" class="${risk ? "risk" : ""}">
      <div class="row"><span>${escape(tags)}</span><a href="#${code}">Link to ${code}</a></div>
      <div class="stages">${state("Saved", s.before)}${state("Frozen", s.after)}${state("Current", now.after)}</div>
      <h2>${escape(h.sectionHeading || "Article summary")}</h2>
      <p class="label">${readable(l.decision)} · Evidence ${l.evidence} · Benefit ${l.benefit}</p>
      <div class="comparison"><section><h3>Original</h3><p>${escape(h.originalText)}</p></section>
      <section><h3>Proposed</h3><p>${l.fragment ? proposed.replace(escape(l.fragment), () => `<mark>${escape(l.fragment)}</mark>`) : proposed}</p></section></div>
      <p><b>Editorial assessment</b> ${escape(l.reason)}</p>
      ${additions.map(w => `<section class="change"><strong>Current warning</strong>
        <p>${escape(w.reason)}</p><p>“${escape(w.text)}”</p></section>`).join("")}
      ${r.finding ? `<p class="finding"><b>Frozen · ${readable(r.finding.finding)}</b> ${escape(r.finding.note)}</p>` : ""}
      <details><summary>Original claims and frozen warnings · ${s.warnings.length} unresolved</summary>
        <p><b>Saved judge · ${escape(s.judge)}</b> ${escape(r.verdict?.note ?? "No verdict")}</p>
        <p>Failed rules · ${escape(h.invariantViolations.join(", ") || "None")}</p>
        ${r.claims.map((c, i) => `<section><b>${i + 1} · ${readable(c.status)} · ${escape(c.claim)}</b>
          <p>${escape(c.evidenceSnippet || "No saved quote")}</p><small>${escape(c.sourceUrl ?? "")}</small></section>`).join("") || "<p>No saved claim records.</p>"}
        ${s.warnings.map((w, i) => `<section><b>${w.claim} · ${readable(w.change)} · ${readable(w.status)}</b>
        <p>${escape(w.text)}</p><p>${escape(w.reason)}</p>
        <p class="finding"><b>${readable(r.notes[i]!.category)}</b> ${escape(r.notes[i]!.explanation)}</p></section>`).join("")}
      </details>
      <details><summary>Source excerpts · ${escape(l.sources)}</summary>
        <p>Selected lines and partial lines from the December crawl. Line numbers refer to the saved Markdown.</p>
        ${l.sources.split(" ").map(evidence).join("")}</details>
      <details><summary>Current check · ${now.warnings.length} unresolved</summary>
        ${now.warnings.map(w => `<section><b>${readable(w.status)} · ${escape(w.text)}</b><p>${escape(w.reason)}</p></section>`).join("") || "<p>No unresolved claims in this check.</p>"}
        <p>${escape(r.after.reasons.join(" · ") || "Eligible under the current replay.")}</p>
      </details>
    </article>`;
  }).join("");
  const pageNames = [...new Set(rows.map(x => x.page))].sort().map(p =>
    `<option value="${p}">${escape(new URL(sources.get(p)!.url).pathname.split("/").pop()!)}</option>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Content Refresh · Editorial audit</title>
<style>
*{box-sizing:border-box} body{margin:0;background:#f6f7f8;color:#181b21;font:15px/1.55 system-ui}main{max-width:1100px;margin:auto;padding:clamp(12px,4vw,42px)}
h1,h2{font:normal clamp(31px,5vw,52px)/1.12 Georgia,serif;letter-spacing:-.026em;margin:18px 0}h2{font-size:clamp(23px,3vw,31px)}
p{max-width:80ch;margin:12px 0}small,.row{color:#515965;font-size:13px}small{display:block}section small:first-child{display:inline}
header>small:before{display:inline-block;content:"";width:10px;height:10px;background:#f60;margin-right:8px}
.stats,.comparison,.row,.filters{display:flex;gap:12px;flex-wrap:wrap}
.stats{margin:24px 0}.stats div{border-top:2px solid #181b21;padding:10px 0;flex:1 1 150px}.stats b{display:block;font:32px Georgia,serif}
.row{justify-content:space-between}.row b{color:#181b21}
article{border:1px solid #d8dce0;border-radius:9px;padding:clamp(14px,3vw,26px);background:white;margin:14px 0;overflow-wrap:anywhere}
.risk{border-left:4px solid #b8330d}.label,.finding b{text-transform:capitalize;font-weight:600;color:#94400b}
.comparison{border-block:1px solid #d8dce0;margin-block:16px;gap:0}
.comparison section{flex:1 1 340px;min-width:0;padding:16px 14px}.comparison section:first-child{background:#f6f7f8}
h3{font-size:13px;margin:0;color:#515965}.comparison p{white-space:pre-wrap;margin-bottom:0}mark{background:#ffdfc5;color:inherit}
summary,select{min-height:44px;font:inherit;cursor:pointer}summary{padding:10px 0;font-weight:600}details{border-top:1px solid #d8dce0}
details section{border-left:2px solid #cdd1d7;padding:6px 12px;margin-bottom:14px}details p{margin:6px 0 12px}
.filters{margin:20px 0 10px}.filters label{flex:1 1 210px;min-width:0;font-weight:600;font-size:14px}
select{display:block;background:white;color:inherit;border:1px solid #828892;padding:8px;width:100%;border-radius:5px;margin-top:6px}
a{color:#333b47;text-underline-offset:3px}
.stages{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;margin-top:12px;border:1px solid #d8dce0;border-radius:6px;overflow:hidden;background:#d8dce0}
.stages div{padding:9px 12px;background:#f6f7f8}.stages div:last-child{background:#fff1e8}
.change{background:#f7f8f9;border-left:3px solid #ff6600;padding:12px;margin-bottom:14px;overflow-wrap:anywhere}
.change p{margin:4px 0}.change p:last-child{color:#515965;font-size:14px}
.row span{max-width:80%}.row a{padding-block:4px}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:right;border-bottom:1px solid #d8dce0;padding:9px 5px}
th:first-child,td:first-child{text-align:left}th{font-weight:600}td:last-child{font-weight:600}
.diagnostics{max-width:740px}.diagnostics details{overflow-wrap:anywhere}
@media(max-width:480px){.stages div{padding:8px}td,th{font-size:12px;padding:7px 3px}}
summary:focus-visible,select:focus-visible{outline:3px solid #b6460d;outline-offset:2px}
@media(max-width:680px){.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:15px 0}.stats div{font-size:13px;padding:6px 0}.stats b{font-size:27px}h1{margin:9px 0}header p{font-size:14px}.filters{margin:12px 0;gap:8px}summary{font-size:14px}}
</style></head><body><main>
<header><small>CONTENT REFRESH &nbsp; / &nbsp; DECEMBER 2026</small>
<h1>Which edits changed?</h1>
<p>${result.edits} saved proposals · ${result.pages} articles reviewed twice · Retrospective replay</p>
<table aria-label="Batch approval comparison">
<thead><tr><th scope="col">Edit outcome</th><th scope="col">Saved</th><th scope="col">Frozen</th><th scope="col">Current</th></tr></thead>
<tbody>${([
  ["Eligible for batch approval", (s: typeof stages.current) => s.eligible],
  ["Unsupported passes", (s: typeof stages.current) => s.unsupported.length],
  ["Blocked edits rated keep", (s: typeof stages.current) => s.blockedKeeps.length],
  ["Uncertain passes", (s: typeof stages.current) => s.uncertainPasses.length],
] as const).map(([name, value]) => `<tr><th scope="row">${name}</th><td>${value(stages.saved)}</td><td>${value(stages.frozen)}</td><td>${value(stages.current)}</td></tr>`).join("")}</tbody></table>
<p>${stages.decisionChanges.length} edits changed eligibility since the frozen replay. ${stages.changedChecksOnly.length} more changed warnings without changing eligibility. Individual review remains important.</p>
<div class="diagnostics">
<details><summary>How to read these figures</summary>
<p>Saved uses the original claims. Frozen applies the previous checker. Current applies this checkout’s rules to the same proposals, saved quotes, judge decisions and invariant results. Pass means eligible for batch approval at that stage. No edit was published in this audit.</p>
<p>One assistant scored shuffled, masked edits before comparing verdicts. The ratings were 13 keep, 19 revise, 9 hold and 2 uncertain. Uncertainty is separate from disagreement. Some aggregate findings were known in advance. We used these examples to guide fixes, so the results cannot estimate future accuracy.</p>
<p>Current passes I’d revise · ${stages.current.editorialRevisions.join(", ") || "None"}. Current passes with uncertain evidence · ${stages.current.uncertainPasses.join(", ") || "None"}. Review the highlighted text in context.</p></details>
<details><summary>Separate wording challenge · ${challenge.unique.current} of ${challenge.unique.total} match</summary>
<p>20 pairs of invented examples tested before the fixes (${challenge.unique.original}/40), after the first revision (${challenge.unique.first}/40) and in this build (${challenge.unique.current}/40). The second revision used these results. This is a development check.</p>
<p>Four renderings per case · ${challenge.formatted.current}/${challenge.formatted.total} match. Differences in capitalization, vocabulary or context can change the result. The renderings repeat the same cases.</p>
${challenge.plain.map(p => `<section><b>${escape(p.area)} · ${escape(p.name)}</b><p>${escape(p.proposed)}</p>
  ${p.before ? `<small>Original · ${escape(p.before)}</small>` : ""}
  ${(p.claims ?? []).map(([claim, quote]) => `<small>${escape(claim)} · “${escape(quote)}”</small>`).join("")}
  <p>Expected ${p.expected} · Original ${p.original} · First ${p.first} · Current ${p.observed}</p></section>`).join("")}</details>
<details><summary>Separate diagnostic pairs · ${probes.filter(p => !p.matches).length} mismatches</summary>
<p>These invented examples test claim rechecking in isolation. They do not count toward the 43 edits.</p>
${probes.map(p => `<section><b>${escape(p.name)} · ${p.matches ? "Match" : "Gap"}</b><p>${escape(p.original)} → ${escape(p.proposed)}</p>
${(p.records ?? []).map(([claim, quote]) => `<small>${escape(claim)} · “${escape(quote)}”</small>`).join("")}
<p>Expected ${p.expect} · Observed ${p.observed}</p></section>`).join("")}</details>
</div></header>
<div class="filters"><label>Show edits<select id="group">
<option value="decision">Changed eligibility</option><option value="">All edits</option><option value="checks">Only warnings changed</option>
<option value="look">Current passes worth checking</option><option value="strict">Blocked edits rated keep</option>
<option value="remaining">Current unsupported passes</option><option value="risk">Frozen unsupported passes</option>
<option value="changed">Saved to frozen changes</option><option value="extra">Warnings added at frozen stage</option><option value="unsupported">All unsupported</option>
<option value="keep">Keep</option><option value="revise">Revise</option><option value="hold">Hold</option><option value="uncertain">Uncertain</option>
<option value="pass">Current passes</option><option value="blocked">Current blocks</option><option value="drift">Any change since frozen</option></select></label>
<label>Article<select id="page"><option value="">All five articles</option>${pageNames}</select></label></div>
<p id="count" role="status"></p>${cards}</main>
<script>
const group=document.querySelector('#group'), page=document.querySelector('#page'), cards=[...document.querySelectorAll('article')];
function filter(){
 let shown=0;
 for(const card of cards){
   card.hidden=!!((group.value&&!card.dataset.groups.split(' ').includes(group.value))||(page.value&&card.dataset.page!==page.value));
   if(!card.hidden)shown++;
 }
 document.querySelector('#count').textContent=shown ? shown+' of '+cards.length+' edits shown' : 'No matches. Choose a different article or group.';
}
group.onchange=page.onchange=filter;
if(cards.some(card=>'#'+card.id===location.hash))group.value='';
filter();
</script></body></html>`;
}

if (process.argv.includes("--masked")) {
  process.stdout.write(JSON.stringify(maskedCases(), null, 2) + "\n");
} else {
  const rows = reviewed();
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "index.html"), render(rows));
  const diagnostics = challengeResults();
  const report = { ...summarize(rows), comparison: comparison(rows), challenge: {
    unique: diagnostics.unique, formatted: diagnostics.formatted, mismatches: diagnostics.mismatches,
  }, controls: controls().map(({name, expect, observed, matches}) => ({ name, expect, observed, matches })) };
  writeFileSync(join(output, "summary.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(report);
  console.log("Report saved to", join(output, "index.html"));
}
