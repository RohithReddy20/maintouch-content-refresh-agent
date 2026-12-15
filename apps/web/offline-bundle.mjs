import { build } from "vite";

/** Bundle one standalone Svelte entry without the application shell, public assets or source maps. */
export async function offlineBundle(entry, name) {
  const result = await build({
    publicDir: false,
    logLevel: "warn",
    build: {
      lib: { entry, name, formats: ["iife"] },
      write: false,
      cssCodeSplit: false,
      sourcemap: false,
    },
  });
  const chunks = (Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output);
  const scripts = chunks.filter(chunk => chunk.type === "chunk");
  const styles = chunks.filter(chunk => chunk.type === "asset" && chunk.fileName.endsWith(".css"));
  if (scripts.length !== 1 || !styles.length) throw new Error("Expected a single script and embedded styles.");
  return {
    css: styles.map(chunk => chunk.source).join("\n"),
    js: scripts[0].code.replace(/<\/script/gi, "<\\/script"),
  };
}
