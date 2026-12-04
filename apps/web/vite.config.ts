import { svelte } from "@sveltejs/vite-plugin-svelte";
import path from "node:path";
import { defineConfig } from "vitest/config";

/** Dev proxy target for `/api` (the Hono API). The browser can also call an API origin directly via VITE_API_BASE. */
const API_PROXY_TARGET = process.env.API_PROXY_TARGET ?? "http://localhost:3001";

export default defineConfig({
  plugins: [svelte()],
  resolve: { alias: { $lib: path.resolve(import.meta.dirname, "src/lib") } },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // SSE streams through the proxy too (no buffering: http-proxy streams chunked responses).
      "/api": { target: API_PROXY_TARGET, changeOrigin: true },
    },
  },
  preview: { port: 4173, proxy: { "/api": { target: API_PROXY_TARGET, changeOrigin: true } } },
  build: { target: "es2022", sourcemap: true },
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
