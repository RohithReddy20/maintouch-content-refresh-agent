import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:5278";

/** Website setup and visibility controls, using browser network fixtures. No database or model credentials needed. */
export default defineConfig({
  testDir: "./e2e",
  testMatch: ["onboarding.spec.ts", "pilot.spec.ts"],
  outputDir: "../../.data/e2e/generalized",
  forbidOnly: !!process.env.CI,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: {
    command: "pnpm exec vite --host 127.0.0.1 --port 5278 --strictPort --bypass-lock",
    url: baseURL,
    reuseExistingServer: false,
  },
});
