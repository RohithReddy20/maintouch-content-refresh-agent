/**
 * READ-ONLY: every view against the seeded maintouch.com workspace. Nothing here mutates: `readOnlyApi` aborts (and
 * fails on) any non-GET /api/ request, and global teardown re-hashes every seeded row.
 */
import { apiGet, expect, openView, test } from "./fixtures";
import { SEEDED_WORKSPACE_ID as WS } from "./env";

test.use({
  readOnlyApi: true,
  expectedApiErrors: [{ status: 422, method: "GET", url: /\/api\/runs\/[^/]+\/preview(\?|$)/, reason: "preview refuses while nothing is approved" }],
});

test("inbox: the 5 awaiting runs under the awaiting filter", async ({ page, request }) => {
  const api = await apiGet<{ items: { id: string }[] }>(request, `/workspaces/${WS}/runs?state=awaiting_approval`);
  expect(api.items).toHaveLength(5);

  await openView(page, "inbox", WS);
  await page.getByTestId("run-filter-awaiting_approval").click();
  const items = page.getByTestId("run-item");
  await expect(items).toHaveCount(5);
  await expect(page.locator('[data-testid="run-item"][data-state="awaiting_approval"]')).toHaveCount(5);
  const shown = await items.evaluateAll((els) => els.map((e) => e.getAttribute("data-run-id")));
  expect(shown.sort()).toEqual(api.items.map((i) => i.id).sort());
});

test("brand: offer-copy finding cites 40 and 97, and 10 cannibalization clusters", async ({ page }) => {
  await openView(page, "brand", WS);
  const offer = page.getByTestId("finding-offer");
  await expect(offer).toBeVisible();
  await expect(offer).toContainText(/\b40\b/);
  await expect(offer).toContainText(/\b97\b/);
  await expect(page.getByTestId("finding-cluster")).toHaveCount(10);
});

test("runs: health alerts render", async ({ page, request }) => {
  const api = await apiGet<{ alerts: unknown[] }>(request, `/workspaces/${WS}/health`);
  expect(api.alerts.length).toBeGreaterThan(0);

  await openView(page, "runs", WS);
  await expect(page.getByTestId("health-alert").first()).toBeVisible();
});

test("aeo: the matrix has 16 cells (8 prompts × 2 engines)", async ({ page }) => {
  await openView(page, "aeo", WS);
  const matrix = page.getByTestId("aeo-matrix");
  await expect(matrix).toBeVisible();
  await expect(matrix.getByTestId("aeo-cell")).toHaveCount(16);
});

test("evals: the rounds table renders", async ({ page }) => {
  await openView(page, "evals", WS);
  await expect(page.getByTestId("rounds-table")).toBeVisible();
});
