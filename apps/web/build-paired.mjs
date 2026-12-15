/** Build the paired review from the same locked text as the original offline packet. */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { articles, choices, format, noteLimit } from "../../evals/editorial-pilot/paired.mjs";
import { offlineBundle } from "./offline-bundle.mjs";

const { css, js } = await offlineBundle("src/paired.ts", "EditorialReview");
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Editorial review · Content Refresh</title>
<style>${css}</style>
</head>
<body>
<main><noscript>Open the review in a browser with JavaScript enabled.</noscript></main>
<script type="application/json" id="packet">${JSON.stringify({ articles, choices, format, noteLimit }).replaceAll("<", "\\u003c")}</script>
<script>${js}</script>
</body>
</html>`;
if (process.argv.includes("--stdout")) {
  process.stdout.write(html);
} else {
  const folder = resolve(import.meta.dirname, "../../.data/reviews/editorial-pilot");
  await mkdir(folder, { recursive: true });
  const path = resolve(folder, "paired-review.html");
  await writeFile(path, html);
  console.log(path);
}
