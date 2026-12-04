/**
 * Self-test of the browser guard on a trivial page served by `page.route` (no app, no API): it must catch console
 * errors, page errors and unexpected /api/ 4xx, honour declared statuses, block mutations in read-only mode, and
 * actually fail the test (the `test.fail` cases pass only if the guard fails them).
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const ORIGIN = "http://harness.e2e.test";

async function serve(page: Page, script: string): Promise<void> {
  await page.route(`${ORIGIN}/**`, async (route) => {
    // Newest route wins: hand mutations to the guard's route (registered first), as in a real run.
    if (route.request().method() !== "GET") return route.fallback();
    const { pathname } = new URL(route.request().url());
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><title>harness</title><p id="ok">trivial page</p><script>${script}</script>`,
      });
    }
    if (pathname === "/api/missing") return json(404, { error: { code: "not_found", message: "no such thing" } });
    if (pathname === "/api/runs/abc/preview") return json(422, { error: { code: "nothing_approved", message: "approve a hunk first" } });
    if (pathname === "/api/ok") return json(200, { ok: true });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(`${ORIGIN}/`);
  await expect(page.locator("#ok")).toHaveText("trivial page");
}

test.describe("browser guard self-test", () => {
  test("a clean page passes", async ({ page, guard }) => {
    await serve(page, `fetch("/api/ok").then((r) => r.json()).then(() => { document.body.dataset.done = "1"; });`);
    await expect(page.locator("body")).toHaveAttribute("data-done", "1");
    expect(guard.problems()).toEqual([]);
  });

  test("records console.error, pageerror and unexpected API 4xx; a declared 422 passes", async ({ page, guard }) => {
    guard.expectApiError({ status: 422, url: /\/api\/runs\/[^/]+\/preview$/, reason: "nothing approved yet" });
    await serve(
      page,
      `console.error("harness: deliberate console.error");
       setTimeout(() => { throw new Error("harness: deliberate uncaught error"); }, 0);
       fetch("/api/missing"); fetch("/api/runs/abc/preview"); fetch("/api/ok");`,
    );
    await expect.poll(() => guard.apiErrors.length).toBe(2);
    await expect.poll(() => guard.pageErrors.length).toBe(1);
    const problems = guard.acknowledge();
    expect(problems).toContainEqual(expect.stringContaining("console.error: harness: deliberate console.error"));
    expect(problems).toContainEqual(expect.stringContaining("pageerror: harness: deliberate uncaught error"));
    expect(problems).toContainEqual(expect.stringContaining("API GET /api/missing → HTTP 404"));
    expect(problems.filter((p) => p.includes("preview") || p.includes("status of 422"))).toEqual([]);
    expect(guard.problems()).toEqual([]);
  });

  test("an unexpected console.error fails the test", async ({ page, guard }) => {
    test.fail(true, "the guard must fail a test that logs console.error");
    await serve(page, `console.error("harness: not acknowledged")`);
    await expect.poll(() => guard.console.filter((c) => c.type === "error").length).toBe(1);
  });

  test("an unexpected API 4xx fails the test", async ({ page, guard }) => {
    test.fail(true, "the guard must fail a test that gets an undeclared 404 from /api/");
    await serve(page, `fetch("/api/missing")`);
    await expect.poll(() => guard.apiErrors.length).toBe(1);
  });

  test.describe("read-only mode", () => {
    test.use({ readOnlyApi: true });

    test("aborts and reports a mutating /api/ request", async ({ page, guard }) => {
      await serve(page, `fetch("/api/ok", { method: "POST", body: "{}" }).catch(() => { document.body.dataset.blocked = "1"; });`);
      await expect(page.locator("body")).toHaveAttribute("data-blocked", "1");
      expect(guard.blocked).toHaveLength(1);
      expect(guard.acknowledge()).toContainEqual(expect.stringContaining("blocked mutating request POST"));
    });
  });
});
