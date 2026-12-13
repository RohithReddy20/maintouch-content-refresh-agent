import { defineConfig } from "@playwright/test";
if (!process.env.JOURNEY_URL) throw new Error("Run pnpm e2e:journey to start the temporary test server.");

export default defineConfig({
  testDir: "./e2e",
  testMatch: "first-use.journey.ts",
  outputDir: "../../.data/e2e/journey",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: "list",
  use: { actionTimeout: 16_000, baseURL: process.env.JOURNEY_URL, screenshot: "only-on-failure", trace: "retain-on-failure" },
});
