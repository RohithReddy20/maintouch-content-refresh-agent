/**
 * Real-browser E2E for the Approval Inbox UI. Starts no servers: it expects
 *   - the API at :3001 with the engine on (the lead's `pnpm dev:api`), and
 *   - the web dev server (`pnpm --filter @maintouch/web dev`, proxies /api to :3001) at E2E_BASE_URL.
 *
 *   pnpm e2e                                  # typecheck e2e/ + every spec
 *   pnpm e2e -- views.spec.ts                 # read-only specs on the seeded workspace
 *   E2E_BASE_URL=http://localhost:5199 pnpm e2e
 *
 * Global setup snapshots the seeded workspace, creates a disposable clone (with its real runs) and checks it renders
 * like the seeded one; global teardown deletes the clone + its git mirror and fails if the seeded workspace changed.
 */
import { defineConfig, devices } from "@playwright/test";
import { BASE_URL, OUTPUT_DIR } from "./e2e/env";

export default defineConfig({
  testDir: "./e2e",
  outputDir: `${OUTPUT_DIR}/results`,
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  // One worker: the flow spec is serial and every spec shares the lead's API.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: `${OUTPUT_DIR}/report`, open: "never" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
