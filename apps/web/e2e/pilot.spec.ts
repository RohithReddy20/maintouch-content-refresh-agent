import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "./fixtures";

test("a reviewer can compare both articles and download decisions entirely offline", async ({ page }, testInfo) => {
  const build = fileURLToPath(new URL("../../../evals/editorial-pilot/build-review.mjs", import.meta.url));
  const html = execFileSync(process.execPath, [build, "--stdout"], { encoding: "utf8" });
  expect(html).not.toMatch(/gpt-6|judge|verifier|costUsd|criteria\.md|approvalEligibility|[0-9a-f]{8}-[0-9a-f]{4}-/i);
  const file = testInfo.outputPath("review.html");
  await writeFile(file, html);
  const remote: string[] = [];
  await page.route(/^https?:/, route => {
    remote.push(route.request().url());
    return route.abort();
  });
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(pathToFileURL(file).href);
  const article = page.locator("article:visible");
  const save = page.getByRole("button", { name: "Download decisions" });
  await article.locator("summary").press("Enter");
  await expect(article.locator("h4:visible")).toHaveCount(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.getByRole("radio", { name: "Unsure" }).press("Space");
  const note = "Check the source again <&>";
  await article.getByRole("textbox").fill(note);
  await expect(save).toBeHidden();
  await page.getByRole("button", { name: /Next article/ }).click();
  await expect(article.getByRole("heading", { level: 2 })).toBeFocused();
  await page.getByRole("radio", { name: "Reject" }).check();
  await page.getByRole("button", { name: "Previous" }).click();
  await expect(page.getByRole("radio", { name: "Unsure" })).toBeChecked();
  await page.getByRole("radio", { name: "Accept" }).check();
  const downloading = page.waitForEvent("download");
  await save.click();
  const download = await downloading;
  expect(JSON.parse(await readFile(await download.path(), "utf8"))).toEqual([
    { title: "Send the shortlist to your client", decision: "Accept", note },
    { title: "Record a date you cannot verify", decision: "Reject", note: "" },
  ]);
  expect(remote).toEqual([]);
});
