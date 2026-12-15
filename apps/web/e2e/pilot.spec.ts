import { execFileSync, spawnSync } from "node:child_process";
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

test("paired review locks independent decisions before showing the actual review controls", async ({ page }, testInfo) => {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const html = execFileSync(process.execPath, ["build-paired.mjs", "--stdout"], { cwd, encoding: "utf8" });
  expect(html).not.toMatch(/gpt-6|judge|verifier|approvalEligibility|inputTokens|costUsd|criteria\.md|[0-9a-f]{8}-[0-9a-f]{4}-|localStorage|fetch\(/i);
  const file = testInfo.outputPath("paired-review.html");
  await writeFile(file, html);
  const remote: string[] = [];
  page.on("request", req => { if (/^https?:/.test(req.url())) remote.push(req.url()); });
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(pathToFileURL(file).href);
  const choice = (name: string) => page.getByRole("radio", { name });
  const next = page.getByRole("button", { name: /Next article/ });
  const back = page.getByRole("button", { name: "Previous" });
  const lock = page.getByRole("button", { name: /Lock and start/ });
  const save = page.getByRole("button", { name: "Download both passes" });
  const notes = page.getByRole("textbox");
  const compare = page.getByRole("button", { name: "Compare wording" });
  const heading = page.getByRole("heading", { level: 2 });
  const screen = async (name: string) => {
    const width = page.viewportSize()!.width;
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(name + "-" + width + ".png"), fullPage: true, animations: "disabled" });
  };

  await expect(page.getByTestId("draft-inputs")).toHaveCount(0);
  await expect(compare).toHaveCount(0);
  await expect(next).toBeDisabled();
  await choice("Unsure").press("Space");
  const note = "Check again <&>\nTwo lines";
  await notes.fill(note);
  await next.press("Enter");
  await expect(lock).toBeDisabled();
  await expect(page.getByTestId("draft-inputs")).toHaveCount(0);
  await choice("Accept").press("Space");
  await notes.fill("Looks fine");
  await screen("first");
  const first = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download first pass" }).press("Enter");
  const baseline = JSON.parse(await readFile(await (await first).path(), "utf8"));
  expect(baseline).toEqual([
    { title: "Send the shortlist to your client", decision: "Unsure", note },
    { title: "Record a date you cannot verify", decision: "Accept", note: "Looks fine" },
  ]);
  await lock.press("Enter");
  await expect(heading).toBeFocused();
  await expect(back).toBeDisabled();
  await expect(lock).toHaveCount(0);
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(notes).toHaveValue("");
  await expect(page.getByText(/Inputs reconstructed/)).toBeVisible();
  await expect(page.getByTestId("draft-inputs")).toContainText("3 supplied");
  await expect(compare).toHaveCount(2);
  await compare.first().press("Enter");
  await expect(page.getByTestId("quote-comparison").first().locator("mark").first()).toContainText("cannot be extended");
  await page.getByRole("button", { name: "Hide comparison" }).press("Enter");
  await compare.first().press("Enter");
  for (const width of [320, 390, 750, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await screen("compare");
  }
  await expect(choice("Revise")).toBeInViewport();
  await choice("Revise").press("Space");
  await notes.fill("Second pass only");
  await next.press("Enter");
  await expect(save).toBeDisabled();
  await expect(notes).toHaveValue("");
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(page.getByTestId("draft-inputs")).toContainText("No search data supplied");
  await expect(page.getByTestId("assessment-body")).toContainText("measured search and answer-engine evidence");
  await expect(page.getByText(/number of distinct comparisons/)).toBeVisible();
  await choice("Reject").press("Space");
  await back.press("Enter");
  await expect(choice("Revise")).toBeChecked();
  await expect(notes).toHaveValue("Second pass only");
  await next.press("Enter");
  await expect(choice("Reject")).toBeChecked();
  await screen("second");
  const combined = page.waitForEvent("download");
  await save.press("Enter");
  const saved = await combined;
  expect(saved.suggestedFilename()).toBe("editorial-comparison.json");
  const data = JSON.parse(await readFile(await saved.path(), "utf8"));
  expect(data).toEqual({
    packet: "editorial-pilot-v1", schemaVersion: 1, articles: [
      { title: baseline[0].title, first: { decision: "Unsure", note }, second: { decision: "Revise", note: "Second pass only" }, comparisonsOpened: 1 },
      { title: baseline[1].title, first: { decision: "Accept", note: "Looks fine" }, second: { decision: "Reject", note: "" }, comparisonsOpened: 0 },
    ],
  });
  const reader = fileURLToPath(new URL("../../../evals/editorial-pilot/results.mjs", import.meta.url));
  const report = execFileSync(process.execPath, [reader, await saved.path()], { encoding: "utf8" });
  expect(report).toContain("Pineframe · Unsure → Revise · 2 of 2 notes supplied · 1 of 2 comparisons opened");
  expect(report).toContain("Decisions changed on 2 of 2 articles.");
  expect(report).not.toContain("Second pass only");
  const [one, two] = data.articles;
  const invalid = testInfo.outputPath("invalid.json");
  for (const input of [
    baseline, { ...data, schemaVersion: 2 }, { ...data, packet: "other" }, { ...data, articles: [one] },
    { ...data, articles: [one, one] }, { ...data, articles: [one, { ...two, comparisonsOpened: 1 }] },
    { ...data, articles: [{ ...one, second: null }, two] },
    { ...data, articles: [{ ...one, first: { decision: "Maybe", note } }, two] },
    { ...data, articles: [{ ...one, second: { decision: "Accept", note: "a".repeat(4001) } }, two] },
  ]) {
    await writeFile(invalid, JSON.stringify(input));
    const result = spawnSync(process.execPath, [reader, invalid], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  }
  await page.reload();
  await expect(next).toBeDisabled();
  await expect(page.getByTestId("draft-inputs")).toHaveCount(0);
  expect(remote).toEqual([]);
});
