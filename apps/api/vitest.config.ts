import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration files each own a database pool and may start multiple pg-boss engines.
    // CPU-based defaults can exhaust a standard PostgreSQL server's 100 connections.
    maxWorkers: 2,
  },
});
