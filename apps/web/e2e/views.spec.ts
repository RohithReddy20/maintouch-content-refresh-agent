/**
 * READ-ONLY: every view against the seeded maintouch.com workspace. Nothing here mutates: `readOnlyApi` aborts (and
 * fails on) any non-GET /api/ request, and global teardown re-hashes every seeded row.
 */
import { apiGet, expect, openView, test } from "./fixtures";
import { cloneState, SEEDED_WORKSPACE_ID as WS } from "./env";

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
  await page.getByRole("link", { name: /Site problems/ }).click();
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

test("inbox and timeline deep links only load details of this website's runs", async ({ page }) => {
  const otherRun = cloneState().runIds[0]!;
  const detailRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(`/api/runs/${otherRun}`)) detailRequests.push(request.url());
  });
  await openView(page, "runs", WS, `&run=${otherRun}`);
  await expect(page.getByText("This run is unavailable for this website")).toBeVisible();
  await page.getByRole("button", { name: "Return to this website’s runs" }).click();
  await expect(page.getByTestId("step-timeline")).toBeVisible();
  await page.goto(`/#/inbox/${otherRun}?ws=${WS}`);
  await expect(page.getByText("This run isn't in this workspace.")).toBeVisible();
  expect(detailRequests).toEqual([]);
});

test("aeo: the matrix has 16 cells (8 prompts × 2 engines)", async ({ page }) => {
  await openView(page, "aeo", WS);
  const matrix = page.getByTestId("aeo-matrix");
  await expect(matrix).toBeVisible();
  await expect(matrix.getByTestId("aeo-cell")).toHaveCount(16);
});

test("evals: the rounds table renders", async ({ page }) => {
  await openView(page, "evals", WS);
  await page.getByRole("link", { name: "Shared benchmark" }).click();
  await expect(page.getByTestId("rounds-table")).toBeVisible();
});

test("a phone reviewer can compare wording, inspect a source and switch edits", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openView(page, "inbox", WS);
  await page.getByTestId("run-item").filter({ hasText: /How to do SEO yourself/i }).click();
  const cards = page.locator('[data-testid="hunk-card"]:visible');
  await expect(cards).toHaveCount(1);
  const first = await cards.getAttribute("data-hunk-id");
  await cards.getByRole("button", { name: "Original", exact: true }).click();
  const original = await cards.locator(".plain-copy").textContent();
  await cards.getByRole("button", { name: "Revised", exact: true }).click();
  await expect(cards.locator(".plain-copy")).not.toHaveText(original!);
  await cards.getByRole("button", { name: "Changes", exact: true }).click();
  await cards.getByRole("button", { name: /^Claim 1/ }).first().press("Enter");
  await expect(cards.getByTestId("claim").first()).toBeFocused();
  await page.getByRole("button", { name: /^Edit 2,/ }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).not.toHaveAttribute("data-hunk-id", first!);
  await expect(cards).toBeFocused();
  await page.getByRole("button", { name: "Show all edits" }).click();
  await expect(cards).toHaveCount(4);
});

test("page priorities open a confirmation for the selected page without starting a refresh", async ({ page }) => {
  await openView(page, "aeo", WS);
  await page.getByRole("link", { name: "Page priorities" }).click();
  const row = page.getByTestId("priority-row").first();
  await expect(row).toHaveAttribute("data-status", "selected");
  const id = await row.getAttribute("data-page-id");
  await row.getByTestId("priority-refresh").click();
  await expect(page).toHaveURL(new RegExp("draft=" + id));
  await expect(page.getByTestId("new-refresh")).toContainText("uses model calls");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("new-refresh")).toHaveCount(0);
  await expect(row.getByTestId("priority-refresh")).toBeFocused();
});

for (const [label, view, section, width, height, testId] of [
  ["saved case links", "evals", "cases", 320, 568, "eval-case-run-link"],
  ["draft actions", "aeo", "priorities&source=open", 768, 1024, "priority-refresh"],
] as const) {
  test(`${label} stay visible when tabbing at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openView(page, view, WS, `&section=${section}`);
    const controls = page.getByTestId(testId);
    await expect(controls.first()).toBeVisible();
    const region = controls.first().locator("xpath=ancestor::*[@role='region'][1]");
    expect(await region.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const expected = await controls.count();
    await controls.first().focus();
    // The path may include page links and expanders between action buttons.
    let seen = 0;
    for (let i = 0; i < expected * 5 && seen < expected; i++) {
      const control = controls.nth(seen);
      if (await control.evaluate(el => el === document.activeElement)) {
        await expect(control).toBeInViewport({ ratio: 0.95 });
        await expect.poll(() => control.evaluate(el => {
          const box = el.getClientRects()[0]!;
          return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        })).toBe(true);
        seen++;
      }
      if (seen < expected) await page.keyboard.press("Tab");
    }
    expect(seen).toBe(expected);
  });
}

test("a rescan link prepares one path and waits for explicit submission", async ({ page }) => {
  await openView(page, "runs", WS, "&section=manual&scan=%2Farticles%2Fguide");
  await expect(page.getByRole("textbox", { name: /URLs or paths/ })).toHaveValue("/articles/guide");
  await expect(page.getByTestId("crawl-start")).toHaveText("Crawl 1 URL");
  // readOnlyApi also fails if preparing the form starts a crawl.
});
