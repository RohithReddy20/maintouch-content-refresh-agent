/** A self-contained practice file. No server, provider, storage, remote fonts or workspace code. */
import { mkdir, writeFile } from "node:fs/promises";
import { build } from "vite";

const result = await build({
  publicDir: false,
  build: {
    lib: { entry: "src/sample.ts", name: "Sample", formats: ["iife"] },
    write: false,
    cssCodeSplit: false,
    sourcemap: false,
  },
});
const chunks = (Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output);
const scripts = chunks.filter(chunk => chunk.type === "chunk");
const styles = chunks.filter(chunk => chunk.type === "asset" && chunk.fileName.endsWith(".css"));
if (scripts.length !== 1 || !styles.length) throw new Error("Expected a single script and embedded styles.");
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Sample review · Content Refresh</title>
<style>
${styles.map(chunk => chunk.source).join("\n")}
body { height: auto; padding: clamp(12px,6vh,72px) clamp(8px,4vw,48px); }
main { max-width: 780px; margin: 0 auto; background: var(--surface); border: 1px solid var(--line); border-top: 2px solid var(--ink); border-radius: var(--r-2); box-shadow: var(--z-1); padding: clamp(12px,4vw,36px); }
header { display: flex; align-items: center; gap: 12px; margin: 0 auto 16px; max-width: 780px; }
header strong { font-size: 14px; }
header span { font-size: 14px; color: var(--text-2); }
header svg { flex-shrink: 0; }
</style>
</head>
<body>
<header><svg width="19" height="19" viewBox="0 0 19 19" aria-hidden="true">
<path fill="#181b21" d="M0 0h5v5H0zM7 0h5v5H7zM0 7h5v5H0zM14 7h5v5h-5zM7 14h5v5H7zM14 14h5v5h-5z"/>
<path fill="#f60" d="M7 7h5v5H7z"/><path fill="#cdd1d7" d="M14 0h5v5h-5zM0 14h5v5H0z"/></svg>
<strong>Content Refresh</strong><span>Sample review</span></header>
<main aria-label="Sample review"><noscript>Open this file in a browser with JavaScript enabled to try the review.</noscript></main>
<script>${scripts[0].code.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>`;
await mkdir("dist", { recursive: true });
await writeFile("dist/sample.html", html);
console.log("Offline practice review saved to dist/sample.html");
