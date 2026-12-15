import type { Page } from "@playwright/test";
import type { RunDetail, RunListItem } from "../src/lib/api/types/runs";
import type { AeoProbeJob } from "../src/lib/api/signals";
import type { WorkspaceOnboarding } from "../src/lib/api/workspaces";
import type { GithubSettings } from "../src/lib/api/workspaces";
import type { SettingsPatch } from "../src/lib/api/types/ops";
import { expect, test } from "./fixtures";

const FIRST = "2d0342be-9b59-484b-b159-33c3db03b746";
const SECOND = "7961d4e8-901f-40f1-ac60-33515b89f0ee";
const BATCH = "f2eb1c0f-0320-471a-a2d6-d3f0c5c50e05";
const websites = [
  { id: FIRST, name: "Oak Press", siteUrl: "https://oak.example" },
  { id: SECOND, name: "Field Notes", siteUrl: "https://field.example" },
];

function setupResult(workspaceId: string, status: WorkspaceOnboarding["status"]): WorkspaceOnboarding {
  return {
    workspaceId, status, pageCount: ["preview", "extracting_brand", "ready"].includes(status) ? 4 : 0,
    brandProfileId: status === "ready" ? "profile-1" : null, jobId: "setup-1",
    error: status === "failed" ? "The sitemap contained no readable pages." : null,
  };
}

/** Drive the real browser UI without starting a paid crawl or probe. The existing views/flow suites cover the seeded API. */
async function mockSites(page: Page, initialCount: number) {
  const state = {
    sites: websites.slice(0, initialCount).map((site) => ({ ...site })),
    status: "ready" as WorkspaceOnboarding["status"],
    secondStatus: "pending" as WorkspaceOnboarding["status"],
    submissions: [] as unknown[],
    retries: [] as unknown[],
    settingsUpdates: [] as { siteId: string; patch: SettingsPatch }[],
    github: {} as Record<string, GithubSettings>,
    sitemaps: {} as Record<string, string>,
    probes: [] as { runsPerPrompt?: number; retryBatchId?: string; requestId: string }[],
    failNextProbeResponse: false,
    usage: { day: "2026-12-11", used: 0, limit: null as number | null },
    resultBatches: [] as string[],
    probe: { workspaceId: FIRST, status: "idle", jobId: null, batchId: null, runsPerPrompt: 1, promptCount: 5,
      engineCount: 2, total: 10, ok: 0, errors: 0, error: null,
      nextPlan: { promptCount: 5, engineCount: 2, generatePrompts: true } } as AeoProbeJob,
    health: { worker: { enabled: true, started: true, workersRunning: true }, llm: {
      provider: "codex", readiness: { status: "ready", authentication: "configured", detail: "Local login configured." },
    } },
  };

  // The network-fixture suite also works offline, with the application's system font fallback.
  await page.route(/^https:\/\/(?:api|cdn)\.fontshare\.com\//, (route) => route.fulfill({ contentType: "text/css", body: "" }));
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api/, "");
    const method = route.request().method();
    if (path === "/health") return route.fulfill({ json: state.health });
    if (path === "/workspaces") {
      if (method === "GET") return route.fulfill({ json: { items: state.sites } });
      state.submissions.push(route.request().postDataJSON());
      if (state.sites.length) return route.fulfill({ status: 409, json: { error: {
        code: "workspace_exists", message: "Website exists", details: { workspaceId: FIRST },
      } } });
      state.sites.push(websites[0]!);
      state.status = "queued";
      return route.fulfill({ status: 201, json: setupResult(FIRST, state.status) });
    }
    const site = state.sites.find((candidate) => path.startsWith(`/workspaces/${candidate.id}`));
    if (!site) return route.fulfill({ status: 404, body: "Unknown website" });
    const resource = path.slice(`/workspaces/${site.id}`.length);
    if (resource === "/costs/limit" && method === "GET") return route.fulfill({ json: state.usage });
    const status = site.id === SECOND ? state.secondStatus : state.status;
    const info = setupResult(site.id, status);
    if (resource === "/settings" && method === "PATCH") {
      const patch = route.request().postDataJSON() as SettingsPatch;
      state.settingsUpdates.push({ siteId: site.id, patch });
      if (patch.name) site.name = patch.name;
      if (patch.sitemapUrl !== undefined) state.sitemaps[site.id] = patch.sitemapUrl || `${site.siteUrl}/sitemap.xml`;
      if (patch.github) state.github[site.id] = { ...patch.github, tokenConfigured: false, effectiveMode: patch.github.mode === "remote" ? "remote" : "local" };
      return route.fulfill({ json: { changed: Object.keys(patch), schedulesNote: null } });
    }
    if (!resource) return route.fulfill({ json: {
      ...site, sitemapUrl: state.sitemaps[site.id] ?? `${site.siteUrl}/sitemap.xml`, gscMode: "live_oauth", gscModeLabel: "Live GSC OAuth",
      github: state.github[site.id] ?? { mode: "local", effectiveMode: "local", repo: null, baseBranch: null, contentDir: "content", tokenConfigured: false },
      gsc: { connected: false }, cms: { adapter: "github_pr" }, runs: { total: 0, byState: {} },
      pages: { total: info.pageCount, byType: {} }, brandProfile: info.brandProfileId ? { id: info.brandProfileId, version: 1 } : null,
      cmsAdapter: "github_pr", cooldownDays: 28, diffBudget: 0.35,
      schedule: { enabled: false, cron: "0 9 * * 1", maxRuns: 1 }, lockedPaths: [],
    } });
    if (resource === "/cms/health") return route.fulfill({ json: { activeAdapter: "github_pr", ok: true,
      adapters: [{ adapterType: "github_pr", mode: "local", ok: true, details: {} },
        { adapterType: "webhook", mode: "signed_webhook", ok: true, details: {} }] } });
    if (resource === "/schedule") return route.fulfill({ json: {
      enabled: false, timezone: "UTC", recentScheduledRuns: [], engine: { available: true },
    } });
    if (resource === "/events") return route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\n\n" });
    if (resource === "/runs") return route.fulfill({ json: { items: [], total: 0 } });
    if (resource === "/onboarding/preview") return route.fulfill({ json: {
      target: "https://oak.example/articles/trees", sources: ["home"],
      coverage: { discovered: 6, stored: 4, failed: 1, omitted: 0, blocked: 1, issues: [{ url: "/broken", reason: "HTTP 404" }] },
      items: [
        { id: "home", path: "/", title: "Oak Press", category: "manual", canSource: true, excerpt: "We publish books." },
        { id: "price", path: "/pricing", title: "Plans", category: "locked", canSource: true, excerpt: "Members pay monthly." },
        { id: "trees", path: "/articles/trees", title: "Trees of Britain", category: "editorial", target: true, canSource: true, excerpt: "Oaks can live for centuries." },
        { id: "empty", path: "/app", title: "Web app", category: "empty", canSource: false, excerpt: "" },
      ].map(p => ({ ...p, wordCount: p.excerpt.length, url: site.siteUrl + p.path })),
    } });
    if (resource === "/onboarding") {
      if (method === "POST") {
        state.retries.push(route.request().postDataJSON());
        state.status = route.request().postDataJSON().sourceIds ? "extracting_brand" : "queued";
        return route.fulfill({ status: 202, json: setupResult(site.id, state.status) });
      }
      return route.fulfill({ json: info });
    }
    if (resource === "/aeo/questions") {
      const questions = (route.request().postDataJSON().questions as string[]).map((text, i) => ({ text, id: String(i) }));
      state.probe.nextPlan = { questions, generatePrompts: false, promptCount: questions.length, engineCount: 2 };
      return route.fulfill({ json: state.probe });
    }
    if (resource === "/aeo/probe") {
      if (method === "POST") {
        state.probes.push(route.request().postDataJSON());
        if (state.failNextProbeResponse) {
          state.failNextProbeResponse = false;
          return route.fulfill({ status: 503, json: { error: { code: "gateway_timeout", message: "Worker response unavailable." } } });
        }
        state.probe = { ...state.probe, status: "queued", batchId: BATCH, total: 20, runsPerPrompt: 2 };
      }
      return route.fulfill({ json: state.probe });
    }
    if (resource === "/aeo") {
      const batch = url.searchParams.get("batchId");
      if (batch) state.resultBatches.push(batch);
      return route.fulfill({ json: { batchId: null, batches: [], matrix: [], summary: null } });
    }
    if (resource === "/brand") return route.fulfill({ json: { profile: { profile: { brandName: site.name } } } });
    if (resource === "/gsc/status") return route.fulfill({ json: {
      workspaceId: site.id, mode: "live_oauth", label: "Live GSC OAuth", connected: false, oauthConfigured: true,
      tokenExpiresAt: null, rowsBySource: { fixture_replay: 0, live_oauth: 0 }, latestWeekBySource: {},
    } });
    if (resource === "/priorities") return route.fulfill({ json: {
      generatedAt: "2026-12-01T10:00:00Z", gscMode: "live_oauth", aeoBatchId: null,
      limit: 1, cooldownDays: 30, selected: [], ranked: [], clusters: [], aeoPromptsUsed: 0, warnings: [],
    } });
    return route.fulfill({ status: 404, body: "Unexpected route" });
  });
  return state;
}

test("practice keeps the setup form intact without sending a site or starting work", async ({ page }, testInfo) => {
  const state = await mockSites(page, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const entry = page.getByRole("button", { name: "Try a sample review" });
  await page.getByLabel("Website address").fill("oak.example/trees");
  await page.getByText("Workspace name and sitemap").click();
  await page.getByLabel("Workspace name", { exact: true }).fill("Oak");
  await expect(page.getByTestId("model-readiness")).toContainText("Codex CLI");
  const writes: string[] = [];
  page.on("request", req => { if (req.method() !== "GET") writes.push(req.url()); });
  await entry.focus();
  await page.keyboard.press("Enter");
  const sample = page.getByTestId("sample-modal");
  await expect(sample).toContainText("No model calls or publishing");
  await expect(sample.getByTestId("practice-reason")).toHaveCount(0);
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await page.screenshot({ path: testInfo.outputPath(`sample-${width}.png`), animations: "disabled" });
    expect(await sample.evaluate(el => [el, ...el.querySelectorAll(".content, section")].every(box => box.scrollWidth <= box.clientWidth))).toBe(true);
  }
  await page.setViewportSize({ width: 320, height: 770 });
  await sample.getByTestId("practice-keep").focus();
  await page.keyboard.press("Enter");
  await expect(sample.getByTestId("practice-reason")).toBeFocused();
  await expect(sample).toContainText("Hold the edit instead");
  await sample.getByRole("button", { name: "Hold instead" }).click();
  await sample.getByRole("button", { name: "Next edit" }).click();
  await expect(sample).toContainText("Edit 2 of 2");
  await sample.getByTestId("practice-keep").click();
  await expect(sample).toContainText("Both versions name Analytics");
  await sample.getByRole("button", { name: "Review decisions" }).click();
  await expect(sample).toContainText("You chose Hold for review");
  await sample.getByRole("button", { name: "Revisit edit 1" }).click();
  await sample.getByRole("button", { name: "Next edit" }).click();
  await sample.getByRole("button", { name: "Review decisions" }).click();
  await sample.getByRole("button", { name: "Start over" }).click();
  await expect(sample).toContainText("Edit 1 of 2");
  await expect(sample.getByTestId("practice-reason")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(entry).toBeFocused();
  await expect(page.getByLabel("Website address")).toHaveValue("oak.example/trees");
  await expect(page.getByLabel("Workspace name", { exact: true })).toHaveValue("Oak");
  expect(state.submissions).toHaveLength(0);
  expect(writes).toEqual([]);
});

test("create a website, correct its sitemap, resume setup and open the inbox", async ({ page, guard }) => {
  const state = await mockSites(page, 0);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Connect your website" })).toBeVisible();

  await expect(page.getByTestId("model-readiness")).toContainText("Codex CLI");
  const address = page.getByLabel("Website address");
  const sample = page.getByRole("button", { name: "Try a sample review" });
  await sample.click();
  await page.getByTestId("practice-hold").click();
  await expect(page.getByText("Hold the edit", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sample).toBeFocused();
  await address.fill("https://me:pass@oak.example/articles");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("alert")).toContainText("without sign-in details");
  expect(state.submissions).toHaveLength(0);

  await address.fill("oak.example/articles/trees?ref=secret#about");
  await page.getByText("Workspace name and sitemap").click();
  await page.getByLabel("Workspace name", { exact: true }).fill("Oak Press");
  await page.getByLabel("Sitemap URL", { exact: true }).fill("https://oak.example/articles.xml");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("heading", { name: "Waiting for the worker" })).toBeVisible();
  expect(state.submissions).toEqual([{ siteUrl: "https://oak.example/articles/trees", name: "Oak Press", sitemapUrl: "https://oak.example/articles.xml" }]);

  state.status = "failed";
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("no readable pages");
  await page.getByLabel("Use another sitemap").fill("https://oak.example/index.xml");
  await page.getByRole("button", { name: "Retry setup" }).click();
  await expect(page.getByRole("heading", { name: "Waiting for the worker" })).toBeVisible();
  state.status = "preview";
  await page.reload();
  await expect(page.getByText("Trees of Britain", { exact: true }).first()).toBeVisible();
  expect(state.retries).toEqual([{ sitemapUrl: "https://oak.example/index.xml" }]);
  await page.getByRole("button", { name: "Build brand profile" }).click();
  await expect(page.getByRole("heading", { name: "Building the brand profile" })).toBeVisible();
  expect(state.retries.at(-1)).toEqual({ sourceIds: ["home"] });

  state.status = "ready";
  await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
  await page.getByRole("button", { name: "Open inbox" }).click();
  await expect(page.getByTestId("view-inbox")).toBeVisible();
  await expect(page.getByRole("button", { name: /Choose a page/ })).toBeVisible();

  await page.getByRole("link", { name: "Add website" }).click();
  await address.fill("oak.example");
  guard.expectApiError({ method: "POST", status: 409, url: /\/api\/workspaces$/, reason: "opening an existing site" });
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByRole("link", { name: "Open existing workspace" }).click();
  await expect(page.getByTestId("view-inbox")).toBeVisible();
});

test("review the scan on mobile, change sources and recover from an unavailable provider", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const state = await mockSites(page, 1);
  state.status = "preview";
  state.health.llm.readiness.status = "unavailable";
  await page.goto(`/#/inbox?ws=${FIRST}`);
  const build = page.getByRole("button", { name: "Build brand profile" });
  await expect(build).toBeDisabled();
  await page.getByText("Browse imported pages and change sources").click();
  await page.getByRole("checkbox", { name: "Plans" }).check();
  await page.getByRole("checkbox", { name: "Oak Press", exact: true }).uncheck();
  await expect(page.getByRole("checkbox", { name: "Web app" })).toBeDisabled();
  await expect(page.getByText(/Plan for 2 model calls/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(state.retries).toHaveLength(0);
  state.health.llm.readiness.status = "ready";
  await page.getByRole("button", { name: "Check again" }).click();
  await build.click();
  await expect(page.getByRole("heading", { name: "Building the brand profile" })).toBeVisible();
  expect(state.retries).toEqual([{ sourceIds: ["price"] }]);
});

test("a bounded article preview shows saved text before spending and only links to the site", async ({ page }) => {
  const state = await mockSites(page, 1);
  state.status = "preview";
  const urls = ["https://oak.example/a", "https://other.example/b", "https://user:secret@oak.example/c", "https://oak.example/d"];
  const items = urls.map((url, i) => ({
    id: String(i), url, title: "Field guide " + (i + 1), path: "/" + (i + 1), category: "editorial",
    excerpt: "# Heading\n\nSaved words for the editor.", wordCount: 1500, canSource: true,
  }));
  let reads = 0;
  await page.route(url => url.pathname.endsWith("/onboarding/preview"), route => {
    reads++;
    return route.fulfill({ json: { target: null, items, sources: ["0"], callLimit: state.usage } });
  });
  await page.setViewportSize({ width: 320, height: 840 });
  await page.goto("/#/inbox?ws=" + FIRST);
  const articles = page.getByRole("region", { name: "Imported articles" });
  await expect(articles.locator("summary")).toHaveCount(3);
  await expect(articles.getByRole("link")).toHaveCount(1);
  await expect(articles.getByRole("link")).toHaveAttribute("href", urls[0]!);
  await expect(articles.getByRole("link")).toHaveAttribute("rel", "noopener noreferrer");
  await expect(articles).toContainText("1,500 words");
  await articles.locator("summary").first().press("Enter");
  await expect(articles.locator("blockquote").first()).toHaveText("Saved words for the editor.");
  await expect(articles).not.toContainText("Field guide 4");
  await expect(page.getByText(/4 articles or guides can be ranked/)).toBeVisible();
  await page.getByText("Browse imported pages and change sources").click();
  await expect(page.getByRole("checkbox", { name: "Field guide 4" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(reads).toBe(1);
  expect(state.retries).toHaveLength(0);
});

test("import review compares missing jump links with live heading targets without starting a run", async ({ page }) => {
  const state = await mockSites(page, 1);
  state.status = "preview";
  const suggested = "#field-guide-" + "woodland-".repeat(9) + "trees:1";
  const items = ["https://oak.example/trees", "https://other.example/out", "https://user:pass@oak.example/b"].map((url, i) => ({
    id: String(i), url, title: "Guide " + (i + 1), path: "/" + i, category: "editorial",
    excerpt: "A field guide.", wordCount: 100, canSource: true,
    jumpLinks: [{ label: "Trees", current: "#field-guide", suggested }],
  }));
  await page.route(url => url.pathname.endsWith("/onboarding/preview"), route =>
    route.fulfill({ json: { target: null, items, sources: ["0"], callLimit: state.usage } }));
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/#/inbox?ws=" + FIRST);
  const checks = page.getByRole("region", { name: "Section links to check" });
  await expect(checks.getByRole("heading")).toHaveText("Check 3 section links");
  const links = checks.getByRole("link");
  await expect(links.first()).toHaveAttribute("href", "https://oak.example/trees#field-guide");
  await expect(links.last()).toHaveAttribute("href", "https://oak.example/trees" + suggested);
  await expect(links.last()).toHaveAttribute("rel", "noopener noreferrer");
  await checks.locator("summary").first().press("Enter");
  await expect(links).toHaveCount(0);
  await checks.locator("summary").nth(1).press("Enter");
  await checks.locator("summary").last().press("Enter");
  await expect(checks.getByText(suggested, { exact: true })).toHaveCount(2);
  await expect(links).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(state.retries).toHaveLength(0);
});

test("mobile users can add and switch websites, and reload an unfinished workspace", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSites(page, 2);
  await page.goto(`/#/inbox?ws=${FIRST}`);
  await expect(page.getByTestId("view-inbox")).toBeVisible();
  const picker = page.getByRole("button", { name: "Switch or add a website" });
  await picker.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Add a website", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Add a website" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await picker.click();
  await page.getByRole("button", { name: /Field Notes/ }).click();
  await expect(page).toHaveURL(new RegExp(`ws=${SECOND}`));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Ready to start setup" })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Ready to start setup" })).toBeVisible();
  await picker.click();
  await page.getByRole("button", { name: /Oak Press/ }).click();
  await expect(page.getByTestId("view-inbox")).toBeVisible();
});

test("a deleted website link offers a route back to a saved site", async ({ page }) => {
  await mockSites(page, 1);
  await page.goto(`/#/inbox?ws=${SECOND}`);
  await expect(page.getByRole("alert")).toContainText("no longer in your workspace list");
  await page.getByRole("link", { name: "Return to a saved website" }).click();
  await expect(page.getByTestId("view-inbox")).toBeVisible();
  await expect(page.getByTestId("workspace-name")).toHaveText("Oak Press");
});

test("website settings persist a scoped publishing target and keep the other website isolated", async ({ page }) => {
  const state = await mockSites(page, 2);
  await page.goto(`/#/inbox?ws=${FIRST}`);
  const choose = page.getByRole("button", { name: "Switch or add a website" });
  await choose.click();
  await page.getByRole("button", { name: "Website settings", exact: true }).click();
  const form = page.getByTestId("website-settings");
  const save = form.getByRole("button", { name: "Save website settings" });
  await expect(save).toBeDisabled();
  await form.getByLabel("Workspace name").fill("Oak Journal");
  await form.getByLabel("Sitemap URL", { exact: true }).fill("https://oak.example/articles.xml");
  await form.getByRole("button", { name: "Publishing" }).click();
  await expect(form.getByRole("status")).toContainText("Local Git mirror check passed");
  await form.getByRole("combobox", { name: "GitHub publishing target" }).selectOption("remote");
  await expect(form.getByRole("status")).toContainText("Save and reopen");
  await form.getByLabel("Repository", { exact: true }).fill("not-a-repo");
  await save.click();
  await expect(form.getByRole("alert")).toContainText("owner/repository");
  await form.getByLabel("Repository", { exact: true }).fill("oak/content");
  await form.getByLabel("Base branch").fill("release/site");
  await form.getByLabel("Content directory").fill("docs/articles");
  await expect(form).toContainText("GITHUB_TOKEN");
  await save.click();
  await expect(form).toHaveCount(0);
  expect(state.settingsUpdates).toEqual([{ siteId: FIRST, patch: { name: "Oak Journal", sitemapUrl: "https://oak.example/articles.xml",
    github: { mode: "remote", repo: "oak/content", baseBranch: "release/site", contentDir: "docs/articles" } } }]);
  await expect(page.getByTestId("workspace-name")).toHaveText("Oak Journal");

  await page.goto(`/#/inbox?ws=${FIRST}&settings=website`);
  await form.getByRole("button", { name: "Publishing" }).click();
  await expect(form.getByLabel("Repository", { exact: true })).toHaveValue("oak/content");
  await form.getByRole("button", { name: "Site", exact: true }).click();
  await form.getByLabel("Sitemap URL", { exact: true }).fill("");
  await save.click();
  await expect(form).toHaveCount(0);
  expect(state.settingsUpdates[1]).toEqual({ siteId: FIRST, patch: { sitemapUrl: null } });
  await page.goto(`/#/inbox?ws=${SECOND}&settings=website`);
  await expect(form.getByLabel("Workspace name")).toHaveValue("Field Notes");
  await form.getByRole("button", { name: "Publishing" }).click();
  await expect(form.getByRole("combobox", { name: "GitHub publishing target" })).toHaveValue("local");
});

test("all settings share one save and validation follows the field across sections", async ({ page }, testInfo) => {
  const state = await mockSites(page, 1);
  await page.goto(`/#/inbox?ws=${FIRST}&settings=website`);
  const form = page.getByTestId("website-settings");
  const save = form.getByRole("button", { name: "Save website settings" });
  const panel = (label: string) => form.getByRole("button", { name: new RegExp("^" + label) });
  await form.getByLabel("Workspace name").fill("Oak Monthly");
  await panel("Refreshes").click();
  const cron = form.getByLabel("Cron expression");
  await cron.fill("bad");
  await panel("Publishing").click();
  await form.getByLabel("Default delivery").selectOption("webhook");
  await save.click();
  await expect(cron).toBeFocused();
  await expect(form.getByRole("alert")).toContainText("5 fields");
  expect(state.settingsUpdates).toHaveLength(0);
  await cron.fill("0 7 * * 1");
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    for (const tab of ["Site", "Publishing", "Refreshes"]) {
      await panel(tab).click();
      await expect(panel(tab)).toHaveAttribute("aria-pressed", "true");
      await expect(panel(tab)).toHaveAccessibleName(new RegExp("unsaved"));
      await form.getByRole("group", { name: "Website settings sections" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(tab + "-" + width + ".png"), animations: "disabled" });
      expect(await form.evaluate(el => [el, ...el.querySelectorAll("form, fieldset, .content")].every(box => box.scrollWidth <= box.clientWidth))).toBe(true);
    }
  }
  await save.click();
  await expect(form).toHaveCount(0);
  expect(state.settingsUpdates).toEqual([{ siteId: FIRST, patch: { name: "Oak Monthly", cmsAdapter: "webhook", scheduleCron: "0 7 * * 1" } }]);
});

test("Search Console disconnect is confirmed for one site and historical rows remain inactive", async ({ page }, testInfo) => {
  await mockSites(page, 2);
  let connected = true;
  const requests: unknown[] = [];
  const status = () => ({
    workspaceId: FIRST, connectionVersion: connected ? 4 : 5, connected, mode: "live_oauth", label: "Live GSC OAuth",
    oauthConfigured: true, propertyUrl: connected ? "sc-domain:oak.example" : null,
    tokenExpiresAt: null, lastSyncAt: connected ? "2026-12-12T00:00:00Z" : null, currentBatch: connected,
    rowsBySource: { fixture_replay: 0, live_oauth: connected ? 125 : 0 }, retainedLiveRows: connected ? 0 : 125,
    latestWeekBySource: {}, lastError: null, needsReconnect: false,
  });
  await page.route("**/workspaces/" + FIRST + "/gsc/status", route => route.fulfill({ json: status() }));
  await page.route("**/workspaces/*/gsc/disconnect", route => {
    requests.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    connected = false;
    return route.fulfill({ json: { status: status(), schedulePending: false } });
  });
  await page.goto(`/#/aeo?ws=${FIRST}&section=priorities&source=open`);
  const open = page.getByTestId("gsc-disconnect");
  await open.click();
  const modal = page.getByTestId("gsc-confirm");
  await expect(modal).toContainText("sc-domain:oak.example");
  await expect(modal).toContainText("Other websites keep their connections");
  await expect(modal).toContainText("Google account permissions stay in place");
  await modal.getByRole("button", { name: "Cancel" }).click();
  expect(requests).toEqual([]);
  await open.click();
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await page.screenshot({ path: testInfo.outputPath("disconnect-" + width + ".png"), animations: "disabled" });
    expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await modal.getByTestId("gsc-disconnect-confirm").click();
  await expect(page.getByTestId("gsc-disconnected")).toContainText("125 historical rows remain");
  await expect(open).toHaveCount(0);
  await expect(page.getByTestId("gsc-sync")).toBeDisabled();
  await page.reload();
  await expect(page.getByTestId("gsc-disconnected")).toContainText("Live traffic is excluded");
  expect(requests).toEqual([["/api/workspaces/" + FIRST + "/gsc/disconnect", { connectionVersion: 4, confirmed: true }]]);
});

test("owner questions can be reviewed and saved before spending quota", async ({ page }) => {
  const state = await mockSites(page, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/aeo?ws=${FIRST}`);
  const control = page.getByTestId("aeo-probe-control");
  await control.getByRole("button", { name: "Use my questions" }).click();
  await control.getByRole("textbox").fill("What grows well in shade?\nWhere can I buy an oak tree?");
  await expect(control.getByTestId("aeo-probe-start")).toBeDisabled();
  await control.getByRole("button", { name: "Save questions" }).click();
  await expect(control).toContainText("4 answer requests");
  await expect(control).toContainText("Questions saved");
  expect(state.probes).toHaveLength(0);
  await page.reload();
  await expect(control).toContainText("What grows well in shade?");
  await control.getByTestId("aeo-probe-start").click();
  await expect(control).toContainText("Probe queued");
  expect(state.probes).toEqual([{ questionIds: ["0", "1"], runsPerPrompt: 1, requestId: expect.any(String) }]);
});

test("a preview accounts for question generation and drops stale counts after a failed read", async ({ page, guard }, testInfo) => {
  const state = await mockSites(page, 1);
  state.usage = { ...state.usage, limit: 15, used: 5 };
  await page.goto("/#/aeo?ws=" + FIRST);
  const control = page.getByTestId("aeo-probe-control");
  const usage = control.getByTestId("daily-requests");
  const check = usage.getByRole("button", { name: "Recheck usage" });
  const start = control.getByTestId("aeo-probe-start");
  await expect(usage).toContainText("10 of 15 requests left");
  await expect(usage).toContainText("at least 11 requests");
  await expect(start).toBeDisabled();
  state.usage.limit = 16;
  await check.press("Enter");
  await expect(start).toBeEnabled();
  await control.getByLabel("Samples per question per engine").selectOption("2");
  await expect(usage).toContainText("at least 21 requests");
  await expect(start).toBeDisabled();
  for (const width of [1360, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await usage.screenshot({ path: testInfo.outputPath("usage-" + width + ".png") });
    expect(await usage.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  guard.expectApiError({ method: "GET", status: 503, url: /costs\/limit$/, reason: "Counter unavailable" });
  await page.route("**/costs/limit", route => route.fulfill({ status: 503, body: "Busy" }), { times: 1 });
  await check.click();
  await expect(usage).toContainText("Daily usage unavailable");
  await expect(usage).not.toContainText(/requests left|No site limit/);
  state.usage.limit = 0;
  await check.click();
  await expect(usage).toContainText("Model requests paused");
  await expect(start).toBeDisabled();
  state.usage.limit = null;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(usage).toContainText("5 used · No site limit");
  await expect(start).toBeEnabled();
  expect(state.probes).toEqual([]);
});

test("probe cost, partial results and retries stay scoped to the selected website", async ({ page }) => {
  const state = await mockSites(page, 1);
  await page.goto(`/#/aeo?ws=${FIRST}`);
  const control = page.getByTestId("aeo-probe-control");
  await control.getByLabel("Samples per question per engine").selectOption("2");
  await expect(control).toContainText("20 answer requests");
  expect(state.probes).toHaveLength(0);
  await control.getByRole("button", { name: "Run visibility check" }).click();
  await expect(control.getByRole("status")).toContainText("Probe queued");
  expect(state.probes).toEqual([{ runsPerPrompt: 2, requestId: expect.any(String) }]);

  state.probe = { ...state.probe, status: "partial", ok: 17, errors: 3 };
  state.usage = { ...state.usage, used: 19, limit: 20 };
  await expect(control.getByRole("status")).toContainText("Some answers are missing");
  await expect(control.getByTestId("daily-requests")).toContainText("1 of 20 requests left");
  await expect(control).toContainText("Retrying all missing answers");
  await expect(control.getByTestId("aeo-probe-start")).toBeDisabled();
  await control.getByRole("button", { name: "Retry 3 missing answers" }).click();
  await expect(control.getByRole("status")).toContainText("Probe queued");
  expect(state.probes).toEqual([{ runsPerPrompt: 2, requestId: expect.any(String) }, { retryBatchId: BATCH, requestId: expect.any(String) }]);
  expect(state.probes[1]!.requestId).not.toBe(state.probes[0]!.requestId);

  state.probe = { ...state.probe, status: "completed", ok: 20, errors: 0, nextPlan: { promptCount: 3, engineCount: 1, generatePrompts: false } };
  await expect(control.getByRole("status")).toContainText("Probe complete");
  await expect.poll(() => state.resultBatches).toContain(BATCH);
  await expect(control).toContainText("6 answer requests");
  await expect(control).not.toContainText("Generating questions");
});

test("provider and worker readiness can be rechecked before creating a site", async ({ page }) => {
  const state = await mockSites(page, 0);
  state.health.worker.workersRunning = false;
  state.health.worker.enabled = false;
  state.health.llm = { provider: "gemini", readiness: { status: "unverified", authentication: "unknown", detail: "Open Gemini to confirm your local login." } };
  await page.goto("/");
  const model = page.getByTestId("model-readiness");
  await expect(model).toContainText("Gemini CLI");
  await expect(model).toContainText("Open Gemini to confirm your local login.");
  await expect(model).toContainText("Start the workflow engine");
  await expect(page.getByTestId("onboarding-create")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Try a sample review" })).toBeEnabled();
  state.health.worker.enabled = true;
  state.health.worker.workersRunning = true;
  state.health.llm = { provider: "codex", readiness: { status: "ready", authentication: "configured", detail: "Local login configured." } };
  await model.getByRole("button", { name: "Check again" }).click();
  await expect(model).toContainText("Codex CLI");
  await expect(model).toContainText("Ready");
  await expect(model).not.toContainText("Start the workflow engine");
  await expect(page.getByTestId("onboarding-create")).toBeEnabled();
  expect(state.submissions).toEqual([]);
});

test("repeating a probe after an uncertain response uses its original request ID", async ({ page, guard }) => {
  const state = await mockSites(page, 1);
  state.failNextProbeResponse = true;
  guard.expectApiError({ method: "POST", status: 503, url: /\/aeo\/probe$/, reason: "the gateway lost the worker response" });
  await page.goto(`/#/aeo?ws=${FIRST}`);
  const start = page.getByTestId("aeo-probe-start");
  await start.click();
  await expect(page.getByRole("alert")).toContainText("Worker response unavailable");
  state.usage = { ...state.usage, used: 11, limit: 11 };
  await page.reload();
  await expect(page.getByTestId("daily-requests")).toContainText("0 of 11 requests left");
  await expect(start).toHaveText("Retry same request");
  await start.click();
  await expect(page.getByTestId("aeo-probe-status")).toContainText("Probe queued");
  expect(state.probes).toHaveLength(2);
  expect(state.probes[0]!.requestId).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  expect(state.probes[1]).toEqual(state.probes[0]);
});

test("a refresh requires confirmation and sends just the selected page", async ({ page }) => {
  const state = await mockSites(page, 1);
  const article = { id: "0d773998-d2d4-421b-87bf-cc8c94e42b02", title: "Spring guide", path: "/spring", url: "https://oak.example/spring" };
  const root = `/api/workspaces/${FIRST}`;
  const submissions: unknown[] = [];
  await page.route((u) => u.pathname === `${root}/pages`, route => route.fulfill({ json: {
    items: [article, { ...article, id: "locked", title: "Private article", locked: true }], total: 2, offset: 0, limit: 10,
  } }));
  await page.route((u) => u.pathname === `${root}/pages/${article.id}`, route => route.fulfill({ json: {
    page: article, runs: [], locks: { locked: false, lockedSections: [] }, cooldown: { inCooldown: false },
  } }));
  await page.route((u) => u.pathname === `${root}/refresh`, route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: { started: [], warnings: ["This page is already being refreshed."] } });
  });
  await page.goto(`/#/inbox?ws=${FIRST}`);
  await page.getByRole("button", { name: /Choose a page/ }).click();
  const picker = page.getByTestId("new-refresh");
  await expect(picker.getByRole("searchbox")).toBeFocused();
  await expect(picker.getByRole("button", { name: /Private article/ })).toBeDisabled();
  await picker.getByRole("button", { name: /Spring guide/ }).click();
  await expect(picker).toContainText("uses model calls");
  await picker.getByRole("button", { name: "Cancel" }).click();
  await expect(picker).toHaveCount(0);
  expect(submissions).toEqual([]);
  state.health.worker.enabled = false;
  await page.getByRole("button", { name: "New refresh" }).click();
  await picker.getByRole("button", { name: /Spring guide/ }).click();
  const start = picker.getByRole("button", { name: "Start refresh" });
  await expect(picker).toContainText("Start the workflow engine");
  await expect(start).toBeDisabled();
  state.health.worker.enabled = true;
  await picker.getByRole("button", { name: "Check again" }).click();
  await expect(start).toBeEnabled();
  expect(submissions).toEqual([]);
  await start.click();
  await expect(picker.getByRole("alert")).toContainText("already being refreshed");
  expect(submissions).toEqual([{ pageId: article.id }]);
});

test("keyboard users can move and wrap within a filter group", async ({ page }) => {
  await mockSites(page, 1);
  await page.goto(`/#/inbox?ws=${FIRST}`);
  const group = page.getByRole("radiogroup", { name: "Filter runs by state" });
  const first = group.getByRole("radio", { name: /Awaiting/ });
  const second = group.getByRole("radio", { name: /Delivery/ });
  await first.focus();
  await page.keyboard.press("ArrowRight");
  await expect(second).toBeFocused();
  await expect(second).toBeChecked();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await expect(first).toBeChecked();
  await expect(first).toBeFocused();
  await expect(group.locator('button[tabindex="0"]')).toHaveCount(1);
});

function sampleRun() {
  const id = "e62f882d-fef2-44f3-bada-15eae32a5496";
  const now = "2026-12-11T10:00:00Z";
  const reason = "The guide already states the current opening hours, and the source pages confirm them.";
  const claims = { verified: 0, ungrounded: 0, needs_review: 0 };
  const row = {
    id, state: "no_changes", trigger: "manual", priorityScore: null, autoApprovable: false, cooldownOverride: false,
    totalCostUsd: 0, error: null, noChangeReason: reason, reviewNote: null, reviewedAt: null, startedAt: now,
    completedAt: now, createdAt: now, updatedAt: now, page: { id: "oak-hours", url: "https://oak.example/guides/hours", path: "/guides/hours", title: "Opening hours" },
    hunks: { total: 0, approved: 0, rejected: 0, edited: 0, pending: 0, invariantFailures: 0, approvalEligible: null, judgeRejects: 0 },
    claims, eval: null, costUsd: 0, costIsEstimate: false,
  } satisfies RunListItem;
  const detail = {
    run: { ...row, pageId: row.page.id, workspaceId: FIRST, brandProfileId: null, baseContentHash: "snapshot-hash", revisionHash: null,
      llmProvider: "codex", draftModel: null, publishAdapter: null },
    page: { ...row.page, h1: "Opening hours", pageType: "blog", wordCount: 75, contentHash: "snapshot-hash", snapshotChangedSinceRun: false,
      locked: false, lastCrawledAt: now, cooldown: { lastPublishedAt: null, lastNoChangeAt: now, cooldownDays: 28,
        cooldownEndsAt: "2027-01-08T10:00:00Z", inCooldown: true, daysRemaining: 28 } },
    priority: { score: null, breakdown: null },
    draft: { summary: null, promptVersion: null, targetQueries: [], cannibalization: { hunksWithConflicts: 0, conflicts: [], targetQueryConflicts: [] },
      linkAudit: [], diffStats: null, invariantReports: { initial: null, final: null }, locateErrors: { initial: [], final: [] }, repair: null },
    hunks: [], pageDiff: { diff: "", includedHunkIds: [], appliedHunkIds: [], applyErrors: [] }, claimSummary: claims, eval: null,
    approval: { policy: "", source: "", error: null, eligibleHunkIds: [], bulkApprovableHunkIds: [], eligible: 0, blocked: 0, pending: 0 },
    steps: [], publications: [], versions: [], cost: { totalUsd: 0, costIsEstimate: false, byPurpose: [] },
  } satisfies RunDetail;

  return { row, detail, id, reason };
}

test("a no-edit result links to the exact offer even during cooldown", async ({ page }) => {
  await mockSites(page, 1);
  const { row, detail, id } = sampleRun();
  await page.route((u) => u.pathname === `/api/workspaces/${FIRST}/runs`,
    route => route.fulfill({ json: { items: [row], total: 1 } }));
  await page.route((u) => u.pathname === `/api/runs/${id}`, route => route.fulfill({ json: {
    ...detail, offerReview: { decision: "unresolved", offers: ["14 days"] },
  } }));
  await page.goto(`/#/inbox/${id}?ws=${FIRST}&filter=all`);
  const notice = page.getByTestId("offer-check");
  await expect(notice).toContainText("14 days");
  await expect(notice.getByRole("link", { name: "Review this offer" })).toHaveAttribute("href", /section=findings.*offer=oak-hours/);
  await expect(page.getByTestId("publish-open")).toHaveCount(0);
});

test("a finished no-change assessment shows its reason without review or publication actions", async ({ page }) => {
  await mockSites(page, 1);
  const { row, detail, id, reason } = sampleRun();
  await page.route((u) => u.pathname === `/api/workspaces/${FIRST}/runs`,
    (route) => route.fulfill({ json: { items: [row], total: 1 } }));
  await page.route((u) => u.pathname === `/api/runs/${id}`, (route) => route.fulfill({ json: detail }));
  await page.goto(`/#/inbox/${id}?ws=${FIRST}&filter=all`);
  const review = page.getByTestId("review-workspace");
  await expect(review.getByTestId("run-state")).toHaveText("No edit proposed");
  await expect(review.getByTestId("offer-check")).toHaveCount(0);
  await expect(review.getByTestId("draft-inputs")).toContainText("not recorded");
  await expect(review.getByTestId("new-search-comparison")).toHaveCount(0);
  await expect(review).toContainText("Automatic recheck paused for 28 days");
  await expect(review).toContainText(reason);
  for (const action of ["publish-open", "bulk-approve", "reject-run-open"]) {
    await expect(review.getByTestId(action)).toHaveCount(0);
  }
});

test("run history and the inbox put the same recorded inputs before the unverified explanation", async ({ page }, testInfo) => {
  const site = await mockSites(page, 1);
  const { row, detail, id } = sampleRun();
  const root = "/api/workspaces/" + FIRST;
  const inputs = { facts: 3, searchSource: null, comparison: "none", strikingQueries: 0, prompts: 0, answerSamples: 0 } as const;
  const reason = "I checked the search metrics and AI answer samples for the store guide. Its hours are current.";
  const older = { ...row, id: "6768e506-f50f-44a9-b90e-85a2b43db01d", page: { ...row.page, url: "https://oak.example/legacy" } };
  const routes: Record<string, unknown> = {
    "/api/health": { ...site.health, db: { ok: true, latencyMs: 1 } },
    [root + "/health"]: { status: "healthy", checkedAt: row.createdAt, alerts: [], errors: [], crawl: { stale: false, lastCrawlAt: null } },
    [root + "/reliability"]: { deadLetters: [], recentFailedSteps: [] },
    [root + "/cooldowns"]: { items: [], overrides: [], cooldownDays: 28 },
    [root + "/costs"]: { items: [] },
    "/api/webhook-receiver/deliveries": { items: [] },
    "/api/webhook-receiver/documents": { items: [] },
    [root + "/runs"]: { items: [{ ...row, noChangeReason: reason }, older], total: 2 },
    ["/api/runs/" + id + "/steps"]: { runId: id, state: row.state, draftInputs: inputs, steps: [] },
    ["/api/runs/" + older.id + "/steps"]: { runId: older.id, state: older.state, draftInputs: null, steps: [] },
    ["/api/runs/" + id]: { ...detail, run: { ...detail.run, noChangeReason: reason },
      draft: { ...detail.draft, inputs, summary: "The existing guide is accurate." } } satisfies RunDetail,
  };
  await page.route(url => url.pathname in routes, route => route.fulfill({ json: routes[new URL(route.request().url()).pathname] }));
  await page.goto("/#/runs?ws=" + FIRST + "&run=" + id);
  const body = page.getByTestId("assessment-body");
  const warning = page.getByTestId("explanation-warning");
  const verify = async () => {
    await expect(warning).toContainText("Neither was supplied");
    await expect(body.getByRole("heading")).toHaveText(["Inputs at draft time", "Draft explanation · Unverified"]);
    await expect(body.getByTestId("draft-inputs")).toContainText("No search data supplied");
    await expect(body.getByTestId("draft-inputs")).toContainText("No answer samples supplied");
    await expect(body.getByText(reason, { exact: true })).toBeVisible();
  };
  await verify();
  await page.getByRole("button", { name: /legacy/ }).press("Enter");
  await expect(body.getByTestId("draft-inputs")).toContainText("not recorded");
  await expect(body).not.toContainText(reason);
  await expect(warning).toHaveCount(0);
  await page.getByRole("button", { name: /guides\/hours/ }).press("Enter");
  await verify();
  for (const width of [1360, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await body.screenshot({ path: testInfo.outputPath("timeline-" + width + ".png") });
    expect(await body.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.getByRole("link", { name: "Open assessment in the inbox" }).press("Enter");
  await expect(page.getByTestId("review-workspace")).toBeVisible();
  await verify();
  await page.getByText("Why this page", { exact: true }).first().click();
  await expect(page.getByTestId("evidence")).toBeVisible();
  await expect(page.getByTestId("evidence")).not.toContainText("What the agent changed");
});

test("new search evidence stays separate from the original inputs and requires confirmation", async ({ page }, testInfo) => {
  await mockSites(page, 1);
  const { row, detail, id } = sampleRun();
  const root = "/api/workspaces/" + FIRST;
  const submitted: unknown[] = [];
  const inputs = { facts: 2, searchSource: null, comparison: "none", strikingQueries: 0, prompts: 0, answerSamples: 0 } as const;
  await page.route(u => u.pathname === root + "/runs", route => route.fulfill({ json: { items: [row], total: 1 } }));
  await page.route(u => u.pathname === "/api/runs/" + id, route => route.fulfill({ json: {
    ...detail, draft: { ...detail.draft, inputs }, newSearchComparison: {
      prior: { clicks: 12.5, impressions: 980, from: "2026-09-14", through: "2026-11-08" },
      recent: { clicks: 8, impressions: 1240, from: "2026-11-09", through: "2026-12-06" },
    },
  } satisfies RunDetail }));
  await page.route(u => u.pathname === root + "/pages/" + row.page.id, route => route.fulfill({ json: {
    page: detail.page, runs: [row], locks: { locked: false, lockedSections: [] }, cooldown: detail.page.cooldown,
  } }));
  await page.route(u => u.pathname === root + "/refresh", route => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill({ json: { started: [], warnings: ["No worker in this test."] } });
  });
  await page.goto("/#/inbox/" + id + "?ws=" + FIRST + "&filter=all");
  const assessment = page.getByRole("region", { name: "Draft assessment" });
  const recorded = assessment.getByTestId("draft-inputs");
  await expect(recorded).toContainText("No search data supplied");
  await expect(recorded).toContainText("No answer samples supplied");
  await expect(recorded).not.toContainText("1,240");
  const comparison = assessment.getByTestId("new-search-comparison");
  await expect(comparison.getByRole("cell")).toHaveText(["12.5", "8", "980", "1,240"]);
  await expect(comparison).toContainText("scaled to four weeks");
  for (const width of [1360, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(assessment).toBeVisible();
    await assessment.screenshot({ path: testInfo.outputPath("assessment-" + width + ".png"), animations: "disabled" });
    expect(await assessment.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  const open = assessment.getByRole("button", { name: /Check again/ });
  const modal = page.getByTestId("new-refresh");
  const start = modal.getByRole("button", { name: "Start refresh" });
  await open.click();
  await expect(modal.getByRole("checkbox")).not.toBeChecked();
  await expect(start).toBeDisabled();
  await modal.getByRole("checkbox").check();
  await expect(start).toBeEnabled();
  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(modal).toBeHidden();
  await open.click();
  await expect(modal.getByRole("checkbox")).not.toBeChecked();
  expect(submitted).toHaveLength(0);
  await modal.getByRole("checkbox").check();
  await start.click();
  await expect(modal).toContainText("No worker in this test.");
  expect(submitted).toEqual([{ pageId: row.page.id, overrideCooldown: true }]);
});

async function editableRun(page: Page) {
  await mockSites(page, 2);
  const { row, detail, id } = sampleRun();
  const hunkId = "f77c426a-b973-401d-8a48-45d2f44b3cdf";
  const text = "The store closes at noon on Saturdays.";
  let signed = false;
  const saved = { ...row, state: "awaiting_approval", noChangeReason: null,
    hunks: { ...row.hunks, total: 1, edited: 1, approvalEligible: 0 } } satisfies RunListItem;
  await page.route((u) => u.pathname === `/api/workspaces/${FIRST}/runs`,
    (route) => route.fulfill({ json: { items: [saved], total: 1 } }));
  await page.route((u) => u.pathname === `/api/runs/${id}`, (route) => route.fulfill({ json: {
    ...detail, run: { ...detail.run, state: "awaiting_approval", noChangeReason: null },
    hunks: [{
      id: hunkId, ordinal: 0, hunkIndex: 0, sectionHeading: "Hours", anchor: "hours", changeType: "update_stats",
      originalText: "Check store hours.", proposedText: "Open on Saturdays.", editedText: text, effectiveText: text,
      rationale: "Update hours", evidenceSignals: [], citedUrls: [], riskLevel: "low", invariantsPassed: true,
      invariantViolations: [], cannibalization: [], reviewStatus: signed ? "approved" : "edited",
      rejectionReason: null, rejectionNote: null, claims: [], claimSummary: row.claims, judgeVerdict: null, linkAudit: [],
      textDiff: "", section: { diff: "", sectionAnchor: "hours", applyError: null },
      approvalEligibility: { eligible: false, reasons: ["no judge verdict for this hunk"], warnings: [] }, createdAt: row.createdAt,
    }],
    approval: { ...detail.approval, blocked: 1 },
  } satisfies RunDetail }));
  return { id, hunkId, text, sign: () => { signed = true; }, isSigned: () => signed };
}

test("unsaved wording survives cancelled Back, in-app navigation, settings and website switches", async ({ page }) => {
  const { id, text } = await editableRun(page);
  const dialogs: string[] = [];
  let accept = false;
  page.on("dialog", async d => { dialogs.push(d.message()); await (accept ? d.accept() : d.dismiss()); });
  const protectedOnReload = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const original = "/#/inbox?ws=" + FIRST + "&filter=all";
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto(original);
  await page.getByTestId("run-item").click();
  await page.getByTestId("hunk-edit").click();
  const area = page.getByTestId("hunk-edit-text");
  const changed = text + " Bring proof of purchase.";
  await expect(area).toHaveValue(text);
  expect(await protectedOnReload()).toBe(false);
  await area.fill(changed);
  expect(await protectedOnReload()).toBe(true);
  const url = page.url();
  await area.press("Escape");
  await expect(area).toHaveValue(changed);
  expect(dialogs).toEqual(["Discard your unsaved wording?"]);
  await page.goBack();
  await expect.poll(() => dialogs.length).toBe(2);
  await expect(page).toHaveURL(url);
  await expect(area).toHaveValue(changed);
  const entries = await page.evaluate(() => history.length);
  await page.getByRole("link", { name: "Back to queue" }).click();
  await expect.poll(() => dialogs.length).toBe(3);
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.length)).toBe(entries);
  await expect(area).toHaveValue(changed);
  const sites = page.getByRole("button", { name: "Switch or add a website" });
  await sites.click();
  await page.getByRole("button", { name: "Website settings", exact: true }).click();
  const settings = page.getByTestId("website-settings");
  await settings.getByLabel("Workspace name").fill("Unpublished name");
  await page.keyboard.press("Escape");
  await expect(settings.getByLabel("Workspace name")).toHaveValue("Unpublished name");
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toBeVisible();
  expect(dialogs.slice(3)).toEqual(Array(2).fill("Discard unsaved website settings and leave this screen?"));
  await settings.getByRole("button", { name: "Discard" }).click();
  await expect(area).toHaveValue(changed);
  expect(await protectedOnReload()).toBe(true);
  await sites.click();
  await page.getByRole("button", { name: /Field Notes/ }).click();
  await expect(page).toHaveURL(url);
  await expect(area).toHaveValue(changed);
  expect(dialogs).toHaveLength(6);
  await area.fill(text);
  expect(await protectedOnReload()).toBe(false);
  await area.press("Escape");
  await page.getByTestId("hunk-reject").click();
  const note = page.getByTestId("reject-note");
  await note.fill("Check the posted notice first.");
  await note.press("Escape");
  await expect(note).toHaveValue("Check the posted notice first.");
  expect(dialogs.at(-1)).toContain("rejection details");
  accept = true;
  await page.goBack();
  await expect(page.getByTestId("run-item")).toBeVisible();
  expect(await protectedOnReload()).toBe(false);
  await page.goForward();
  await expect(page.getByTestId("hunk-card")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(id));
  await expect(note).toHaveCount(0);
  expect(dialogs).toHaveLength(8);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(changed);
});

test("saved wording stays unverified on reload and requires individual sign-off", async ({ page }) => {
  const { id, hunkId, text, sign, isSigned } = await editableRun(page);
  await page.route((u) => u.pathname === `/api/runs/${id}/hunks/${hunkId}/review`, (route) => {
    expect(route.request().postDataJSON()).toEqual({ action: "approve", editedText: text });
    sign();
    return route.fulfill({ json: {} });
  });
  await page.goto(`/#/inbox/${id}?ws=${FIRST}&filter=all`);
  const card = page.getByTestId("hunk-card");
  await expect(card).toContainText("Needs sign-off");
  await page.reload();
  await expect(card).toContainText("have not been verified");
  await expect(card).not.toContainText("judge accepts");
  await expect(page.getByTestId("bulk-override")).toHaveCount(0);
  await card.getByRole("button", { name: "Sign off on my text" }).click();
  await expect.poll(isSigned).toBe(true);
  await page.reload();
  await expect(card).toContainText("Signed off by reviewer");
  await expect(card).toContainText("have not been verified");
});

test("declining an inbox filter or search change keeps the active filter and unsaved draft", async ({ page }) => {
  const { id } = await editableRun(page);
  await page.goto(`/#/inbox/${id}?ws=${FIRST}&filter=all`);
  await page.getByTestId("hunk-edit").click();
  const area = page.getByTestId("hunk-edit-text");
  await area.fill("Open by appointment.");
  const prompts: string[] = [];
  page.on("dialog", async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); });
  await page.getByTestId("run-filter-failed").click();
  await expect(page.getByTestId("run-filter-all")).toBeChecked();
  const field = page.getByRole("searchbox", { name: "Page title or path" });
  await field.fill("appointments");
  await field.press("Enter");
  await expect(area).toHaveValue("Open by appointment.");
  expect(prompts).toHaveLength(2);
  expect(page.url()).not.toContain("appointments");
});

test("source check is opt-in and distinguishes changed files from stale local drafts", async ({ page }, testInfo) => {
  const state = await mockSites(page, 1);
  const { row, detail, id } = sampleRun();
  state.github[FIRST] = { mode: "remote", repo: "oak/content", effectiveMode: "remote", tokenConfigured: true };
  let stale = false;
  const run = { ...row, state: "awaiting_approval", noChangeReason: null, hunks: { ...row.hunks, total: 1, pending: 1 } };
  await page.route(u => u.pathname === "/api/workspaces/" + FIRST + "/runs",
    route => route.fulfill({ json: { items: [run], total: 1 } }));
  await page.route(u => u.pathname === "/api/runs/" + id, route => route.fulfill({ json: {
    ...detail, run: { ...detail.run, state: "awaiting_approval", noChangeReason: null },
    page: { ...detail.page, snapshotChangedSinceRun: stale },
    hunks: [{ id: "h1", ordinal: 0, hunkIndex: 0, sectionHeading: "Hours", anchor: "hours", changeType: "tighten_structure",
      originalText: "Check the store hours.", proposedText: "Check store hours.", editedText: null, effectiveText: "Check store hours.",
      rationale: "Shorten the copy", evidenceSignals: [], citedUrls: [], riskLevel: "low", invariantsPassed: true,
      invariantViolations: [], cannibalization: [], reviewStatus: "pending", rejectionReason: null, rejectionNote: null,
      claims: [], claimSummary: detail.claimSummary, judgeVerdict: null, linkAudit: [], textDiff: "",
      section: { diff: "", sectionAnchor: "hours", applyError: null },
      approvalEligibility: { eligible: true, reasons: [], warnings: [] }, createdAt: row.createdAt }],
    approval: { ...detail.approval, bulkApprovableHunkIds: ["h1"], pending: 1 },
  } }));
  let reads = 0;
  await page.route(u => u.pathname === "/api/runs/" + id + "/source-check", route => route.fulfill({ json: {
    status: ["missing", "different", "matched"][reads++], repo: "oak/content", branch: "main", filePath: "docs/guides/hours.md",
    baseSha: "1874321bbaf6", checkedAt: "2026-12-13T10:00:00.000Z",
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/inbox/${id}?ws=${FIRST}&filter=all`);
  const check = page.getByTestId("source-check");
  await expect(check).toContainText("Source not checked");
  expect(reads).toBe(0);
  for (const label of ["File missing", "Different Markdown", "Markdown matches"]) {
    await check.getByRole("button").click();
    await expect(check).toContainText(label);
    await expect(check).toContainText("docs/guides/hours.md");
    expect(await check.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await check.screenshot({ path: testInfo.outputPath(label + ".png") });
  }
  await expect(page.getByTestId("hunk-approve")).toBeEnabled();
  stale = true;
  await page.reload();
  await expect(page.getByTestId("run-gate")).toContainText("This draft is outdated");
  await expect(page.getByTestId("run-gate")).not.toContainText("passed");
  await expect(page.getByTestId("hunk-approve")).toHaveCount(0);
  await expect(page.getByTestId("hunk-edit")).toBeDisabled();
  await expect(page.getByTestId("bulk-approve")).toHaveCount(0);
  await expect(page.getByTestId("publish-open")).toHaveCount(0);
  await page.getByRole("button", { name: "Close outdated draft" }).click();
  await expect(page.getByRole("dialog")).toContainText("original edits in history");
  await expect(page.getByTestId("reject-run-reason")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(check).toHaveCount(0);
  expect(reads).toBe(3);
});

test("the inbox distinguishes a matching quote from a supported claim on a phone", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSites(page, 2);
  const { row, detail, id } = sampleRun();
  const text = "Most stores open on Sundays.";
  let failure: { at: string; status: number } | null = null;
  const claims = { verified: 0, needs_review: 1, ungrounded: 0 };
  const item = { ...row, state: "awaiting_approval", noChangeReason: null, claims,
    hunks: { ...row.hunks, total: 1, pending: 1, approvalEligible: 0 } } satisfies RunListItem;
  await page.route((u) => u.pathname === "/api/workspaces/" + FIRST + "/runs",
    (route) => route.fulfill({ json: { items: [item], total: 1 } }));
  await page.route((u) => u.pathname === "/api/runs/" + id, (route) => route.fulfill({ json: {
    ...detail, run: { ...detail.run, state: "awaiting_approval", noChangeReason: null },
    page: { ...detail.page, latestFetchFailure: failure },
    hunks: [{
      id: "h1", ordinal: 0, hunkIndex: 0, sectionHeading: "Hours", anchor: "hours", changeType: "update_stats",
      originalText: "Check store hours.", proposedText: text, editedText: null, effectiveText: text,
      rationale: "Update hours", evidenceSignals: [], citedUrls: [], riskLevel: "medium", invariantsPassed: true,
      invariantViolations: [], cannibalization: [], reviewStatus: "pending", rejectionReason: null, rejectionNote: null,
      claims: [{ id: "c1", claim: text, claimType: "other", status: "needs_review", factId: null, sourceUrl: row.page.url,
        sourceFailure: failure, evidenceSnippet: "Some stores open on Sundays.", sourceCrawledAt: "2026-12-04T08:30:00Z",
        context: { kind: "passage", before: "Check opening hours by location. ", after: " Holiday hours vary by store." }, evidenceVerbatim: true, downgradedFrom: "verified", origin: "llm",
        reasoning: "Check the word most. Verifier said: Sunday opening confirmed.", verifierModel: "mock", fact: null }],
      claimSummary: claims, judgeVerdict: null, linkAudit: [],
      textDiff: "", section: { diff: "", sectionAnchor: "hours", applyError: null },
      approvalEligibility: { eligible: false, reasons: ["1 claim(s) need review"], warnings: ["needs_review_claims:1"] }, createdAt: row.createdAt,
    }],
    claimSummary: claims, approval: { ...detail.approval, blocked: 1, pending: 1 },
  } satisfies RunDetail }));
  await page.goto("/#/inbox/" + id + "?ws=" + FIRST + "&filter=all");
  const claim = page.getByTestId("claim");
  await expect(claim.getByText(/Quote found/)).toBeVisible();
  await expect(claim.getByText("Check the word most.")).toBeVisible();
  await expect(claim.getByText("Sunday opening confirmed.")).toBeHidden();
  await claim.getByRole("button", { name: "Compare wording" }).press("Enter");
  const comparison = claim.getByTestId("quote-comparison");
  await expect(comparison.locator("mark")).toHaveText(["Some", "Most"]);
  await expect(comparison.locator("div > div > p")).toHaveText(["Some stores open on Sundays.", text]);
  await comparison.screenshot({ path: testInfo.outputPath("compare-phone.png") });
  // Removing the focused row during navigation dispatches focusout inside Svelte's DOM teardown.
  await expect(claim.getByRole("button", { name: "Hide comparison" })).toBeFocused();
  await page.goto("/#/inbox?ws=" + SECOND);
  await expect(claim).toHaveCount(0);
  await page.goto("/#/inbox/" + id + "?ws=" + FIRST + "&filter=all");
  await expect(claim.getByRole("button", { name: "Compare wording" })).toBeVisible();
  await expect(claim).not.toHaveClass(/\bon\b/);
  const context = claim.getByTestId("saved-context");
  await context.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(context.getByText(/Holiday hours vary/)).toBeVisible();
  await expect(context.locator("mark")).toHaveText("Some stores open on Sundays.");
  await expect(claim).toHaveAttribute("data-status", "needs_review");
  await expect(page.getByTestId("bulk-approve")).toBeDisabled();
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await context.evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: testInfo.outputPath(`context-${width}.png`), animations: "disabled" });
    expect(await context.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await claim.getByText("Original verifier reasoning").click();
  await expect(claim.getByText("Sunday opening confirmed.")).toBeVisible();
  await page.getByTestId("export-edit").click();
  const file = page.getByTestId("review-file");
  await file.getByLabel(/Question for the reviewer/).fill("Which stores open on Sundays?");
  await expect(file.getByLabel("File preview")).toHaveValue(/Some stores open on Sundays/);
  await expect(file.getByLabel("File preview")).not.toHaveValue(/Sunday opening confirmed|Holiday hours vary|Check opening hours by location/);
  await expect(file.getByLabel("File preview")).toHaveValue(/Needs review/);
  await expect(file.getByLabel("File preview")).toHaveValue(/Which stores open on Sundays/);
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await page.screenshot({ path: testInfo.outputPath(`export-${width}.png`), animations: "disabled" });
    expect(await file.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  const prompts: string[] = [];
  page.on("dialog", async d => { prompts.push(d.message()); await d.dismiss(); });
  await file.getByRole("button", { name: "Cancel" }).click();
  await expect(file.getByLabel(/Question for the reviewer/)).toHaveValue("Which stores open on Sundays?");
  const downloading = page.waitForEvent("download");
  await file.getByTestId("download-edit").click();
  await downloading;
  await file.getByRole("button", { name: "Done" }).click();
  await expect(file).toHaveCount(0);
  expect(prompts).toEqual(["Discard your unsaved review details?"]);
  await expect(page.getByTestId("bulk-approve")).toBeDisabled();

  failure = { at: "2026-12-12T08:30:00Z", status: 404 };
  await page.setViewportSize({ width: 320, height: 700 });
  await page.reload();
  const notice = page.getByTestId("target-failure");
  await expect(notice).toContainText("HTTP 404");
  await expect(page.getByTestId("bulk-approve")).toBeHidden();
  await expect(claim.getByTestId("source-failure")).toContainText("HTTP 404");
  await expect(claim.getByText(/Quote found/)).toBeHidden();
  await expect(claim.getByRole("button", { name: "Compare wording" })).toHaveCount(0);
  await expect(context).toHaveCount(0);
  for (const link of [notice, claim]) {
    const href = await link.getByRole("link", { name: /Set up a/ }).getAttribute("href");
    const query = new URLSearchParams(href!.split("?")[1]);
    expect(query.get("ws")).toBe(FIRST);
    expect(query.get("section")).toBe("manual");
    expect(query.get("scan")).toBe("/guides/hours");
  }
  await notice.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("scan-failure-320.png"), animations: "disabled" });
});

test("older inbox pages, literal search and the selected run survive retry, Back and reload", async ({ page, guard }, testInfo) => {
  await mockSites(page, 1);
  const { row, detail } = sampleRun();
  const rows = Array.from({ length: 53 }, (_, i) => ({
    ...row, id: "16baf59a-9190-4535-b786-" + String(i).padStart(12, "0"),
    page: { ...row.page, title: "Guide " + (i + 1), path: "/offers/65%_off/" + (i + 1) },
  }));
  let failNext = false;
  const terms: string[] = [];
  await page.route(u => u.pathname === "/api/workspaces/" + FIRST + "/runs", async route => {
    const query = new URL(route.request().url()).searchParams;
    const ids = query.get("ids");
    const term = query.get("q") ?? "";
    const offset = Number(query.get("offset"));
    const limit = Number(query.get("limit"));
    if (!ids) terms.push(term);
    if (failNext && offset) {
      failNext = false;
      return route.fulfill({ status: 503, json: { error: { code: "offline", message: "Run list unavailable" } } });
    }
    const matches = rows.filter(r => (!ids || ids === r.id) && (!query.get("state") || query.get("state") === r.state)
      && (r.page.path.includes(term) || r.page.title.includes(term)));
    return route.fulfill({ json: { items: matches.slice(offset, offset + limit), total: matches.length, offset, limit } });
  });
  await page.route(u => u.pathname.startsWith("/api/runs/"), route => {
    const item = rows.find(r => r.id === new URL(route.request().url()).pathname.split("/").at(-1))!;
    return route.fulfill({ json: { ...detail, run: { ...detail.run, id: item.id }, page: { ...detail.page, ...item.page } } });
  });
  await page.setViewportSize({ width: 320, height: 840 });
  await page.goto("/#/inbox?ws=" + FIRST + "&filter=all");
  const queue = page.getByRole("complementary", { name: "Review inbox" });
  const list = queue.getByTestId("run-item");
  const search = queue.getByRole("searchbox");
  await expect(list).toHaveCount(50);
  await search.fill("65%_off");
  expect(terms).toEqual([""]);
  await search.press("Enter");
  await expect(queue).toContainText("53 matches");
  await queue.getByTestId("run-filter-no_changes").click();
  await expect(queue).toContainText("1–50 of 53");
  await expect(queue.getByTestId("run-filter-no_changes")).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("queue-320.png") });
  guard.expectApiError({ method: "GET", status: 503, url: /\/runs\?/, reason: "Older page unavailable" });
  failNext = true;
  await queue.getByRole("button", { name: "Older →" }).press("Enter");
  await expect(queue.getByRole("alert")).toContainText("Run list unavailable");
  await expect(list).toHaveCount(0);
  await queue.getByRole("button", { name: "Try again" }).click();
  await expect(list).toHaveCount(3);
  await expect(queue).toContainText("51–53 of 53");
  await expect(queue.getByRole("button", { name: "Older →" })).toBeDisabled();
  await list.last().press("Enter");
  await expect(page.getByTestId("review-workspace")).toContainText("Guide 53");
  await page.reload();
  await page.getByRole("link", { name: "Back to queue" }).click();
  await expect(search).toHaveValue("65%_off");
  await expect(list).toHaveCount(3);
  await expect(list.last()).toBeFocused();
  await expect(page).toHaveURL(/offset=50/);
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 844 });
    await queue.screenshot({ path: testInfo.outputPath("older-" + width + ".png") });
    expect(await queue.evaluate(el => [el, ...el.querySelectorAll("form, header, nav, .seg")].every(n => n.scrollWidth <= n.clientWidth + 1))).toBe(true);
  }
  await queue.getByRole("button", { name: "← Newer" }).click();
  await expect(list).toHaveCount(50);
  await search.fill("Guide 53");
  await search.press("Enter");
  await expect(list).toHaveCount(1);
  await expect(list).toContainText("Guide 53");
  await queue.getByTestId("run-filter-failed").click();
  await expect(queue).toContainText("No matches in this view");
  await queue.getByRole("button", { name: "Search all states" }).click();
  await expect(list).toHaveCount(1);
  await queue.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(list).toHaveCount(50);
  await page.goto("/#/inbox/" + rows[52]!.id + "?ws=" + FIRST + "&filter=failed");
  await expect(page.getByTestId("review-workspace")).toContainText("Guide 53");
  await expect(list).toHaveCount(0);
});

test("failed assessments distinguish pre-review errors, active work, uncertain delivery and archives", async ({ page }, testInfo) => {
  const state = await mockSites(page, 1);
  state.usage.limit = 0;
  const { row, detail, id } = sampleRun();
  const error = "The daily model request limit was reached.";
  const failed = { ...row, state: "failed", noChangeReason: null, error } satisfies RunListItem;
  const step = { id: "attempt", step: "drafting", status: "failed", attempt: 1, error, costUsd: 0,
    startedAt: row.createdAt, finishedAt: row.completedAt, durationMs: 0 } as const;
  const run: RunDetail = {
    ...detail, run: { ...detail.run, state: "failed", noChangeReason: null, error },
    page: { ...detail.page, activeRunId: null }, steps: [step],
  };
  const root = "/api/workspaces/" + FIRST;
  const writes: string[] = [];
  page.on("request", request => { if (request.method() !== "GET") writes.push(request.url()); });
  await page.route(u => u.pathname === root + "/runs", route => route.fulfill({ json: { items: [failed], total: 1 } }));
  await page.route(u => u.pathname === "/api/runs/" + id, route => route.fulfill({ json: run }));
  await page.route(u => u.pathname === root + "/pages/" + row.page.id, route => route.fulfill({ json: {
    page: detail.page, runs: [failed], locks: { locked: false, lockedSections: [] }, cooldown: { inCooldown: false },
  } }));
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto("/#/inbox/" + id + "?ws=" + FIRST + "&filter=failed");
  const panel = page.getByRole("region", { name: "Failed refresh" });
  const restart = panel.getByRole("button", { name: /Set up a new refresh/ });
  await expect(panel).toContainText("The draft couldn’t be completed");
  await expect(panel.getByRole("link", { name: "View run timeline" })).toHaveAttribute("href", new RegExp("run=" + id));
  await expect(panel.getByRole("link", { name: "Check site limit" })).toHaveAttribute("href", /section=costs/);
  await expect(page.getByTestId("review-workspace")).not.toContainText("proposed no edits");
  await panel.locator("summary").press("Enter");
  await expect(panel.getByText(error, { exact: true })).toBeVisible();
  await panel.screenshot({ path: testInfo.outputPath("failure-320.png") });
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await restart.press("Enter");
  const confirm = page.getByTestId("new-refresh");
  await expect(confirm).toContainText("Model requests paused");
  await expect(confirm.getByRole("button", { name: "Start refresh" })).toBeDisabled();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  run.page.activeRunId = BATCH;
  await page.reload();
  await expect(panel.getByRole("link", { name: /current refresh/ })).toHaveAttribute("href", new RegExp(BATCH));
  await expect(restart).toHaveCount(0);
  run.page.activeRunId = null;
  run.page.latestFetchFailure = { status: 404, at: row.createdAt };
  await page.reload();
  await expect(panel.getByRole("link", { name: /rescan/ })).toHaveAttribute("href", /scan=%2Fguides%2Fhours/);
  await expect(restart).toHaveCount(0);
  run.page.latestFetchFailure = null;
  run.steps = [];
  await page.reload();
  await expect(panel).toContainText("don’t confirm where");
  await expect(restart).toHaveCount(0);
  run.steps = [{ ...step, step: "publishing", error: "Response lost" }];
  run.run.error = "Response lost";
  await page.reload();
  await expect(panel).toContainText("may have reached the destination");
  await expect(panel.getByRole("link", { name: "Inspect deliveries" })).toHaveAttribute("href", /section=publications/);
  await expect(restart).toHaveCount(0);
  run.steps = [step];
  await page.route(u => u.pathname === root, route => route.fulfill({ json: {
    ...state.sites[0], archivedAt: row.createdAt, runs: { total: 1, byState: { failed: 1 } }, pages: { total: 1 }, brandProfile: { version: 1 },
  } }));
  await page.reload();
  await expect(panel).toContainText("archived website");
  await expect(panel.locator("button, a")).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test("API pricing uses separate token buckets in memory and resets between websites", async ({ page }, testInfo) => {
  const site = await mockSites(page, 2);
  site.secondStatus = "ready";
  const { id, row } = sampleRun();
  const pilot = {
    inputTokens: 40859, outputTokens: 1156, cacheReadTokens: 0, cacheWriteTokens: 0,
    costUsd: 0.06263375, estimatedUsd: 0.06263375, reportedUsd: 0, calls: 4, estimatedCalls: 4,
    failedCalls: 0, zeroTokenCalls: 0, costIsEstimate: true, allEstimated: true,
    avgLatencyMs: 800, p50LatencyMs: 600, models: ["Example"], purposes: ["draft_hunks"],
    firstAt: row.createdAt, lastAt: row.createdAt,
  };
  const totals = { ...pilot, models: ["Example", "Another"], failedCalls: 1, zeroTokenCalls: 1, calls: 5,
    estimatedCalls: 5, cacheReadTokens: 100, cacheWriteTokens: 200 };
  const routes: Record<string, unknown> = {
    "/api/health": { ...site.health, db: { ok: true, latencyMs: 1 } },
    "/api/webhook-receiver/deliveries": { items: [] },
    "/api/webhook-receiver/documents": { items: [] },
  };
  for (const ws of [FIRST, SECOND]) {
    const root = "/api/workspaces/" + ws;
    routes[root + "/health"] = { status: "healthy", checkedAt: row.createdAt, alerts: [], errors: [], crawl: { stale: false, lastCrawlAt: null } };
    routes[root + "/reliability"] = { deadLetters: [], recentFailedSteps: [] };
    routes[root + "/cooldowns"] = { items: [], overrides: [], cooldownDays: 28 };
    routes[root + "/runs"] = { items: [], total: 0 };
  }
  await page.route(url => url.pathname in routes, route => route.fulfill({ json: routes[new URL(route.request().url()).pathname] }));
  await page.route(url => url.pathname.endsWith("/costs"), route => {
    const groupBy = new URL(route.request().url()).searchParams.get("groupBy");
    const group = groupBy === "run" ? { ...pilot, key: id, label: "Guide", meta: { path: "/guide", runCreatedAt: row.createdAt } }
      : { ...totals, key: "draft_hunks", label: "Draft", meta: {} };
    return route.fulfill({ json: { groupBy, totals, groups: [group], callLimit: site.usage } });
  });
  await page.goto("/#/runs?ws=" + FIRST + "&section=costs");
  const calculator = page.getByTestId("rate-calculator");
  const open = calculator.locator("summary");
  await expect(page.getByTestId("cost-ledger")).toContainText("42,315 tokens");
  await open.press("Enter");
  await expect(calculator).toContainText("combines multiple models");
  await expect(calculator).toContainText("1 entry has no recorded tokens");
  const input = calculator.getByRole("textbox", { name: /Uncached input/ });
  const output = calculator.getByRole("textbox", { name: /Output/ });
  const total = calculator.getByTestId("rate-total");
  const requests: string[] = [];
  page.on("request", r => requests.push(r.url()));
  await input.fill("1.25");
  await output.fill("10");
  await expect(total).toContainText("Enter a rate");
  await calculator.getByRole("textbox", { name: /Cache reads/ }).fill("0.125");
  await calculator.getByRole("textbox", { name: /Cache writes/ }).fill("0");
  await expect(total).toContainText("$0.06264625");
  await input.fill("-5");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(total).not.toContainText("$");
  await input.fill("1.25");
  for (const width of [1360, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await calculator.screenshot({ path: testInfo.outputPath("rates-" + width + ".png") });
    expect(await calculator.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await calculator.getByLabel("Usage to price").selectOption(id);
  await expect(total).toContainText("$0.06263375");
  await expect(calculator).toContainText("42,015 tokens");
  await expect(calculator.getByRole("textbox")).toHaveCount(2);
  expect(requests).toEqual([]);
  await page.goto("/#/runs?ws=" + SECOND + "&section=costs");
  await expect(page.getByTestId("workspace-name")).toHaveText("Field Notes");
  await open.press("Enter");
  await expect(input).toHaveValue("");
  await expect(output).toHaveValue("");
  await expect(calculator.getByLabel("Usage to price")).toHaveValue("");
});

test("a verified quote can carry a restriction that deserves a closer look without changing approval", async ({ page }, testInfo) => {
  await mockSites(page, 1);
  const { id, row, detail } = sampleRun();
  const text = "Workshop passes last four weeks.";
  const quote = "Workshop passes last four weeks and cannot be resold.";
  const claims = { ...row.claims, verified: 1 };
  const run = { ...row, state: "awaiting_approval", noChangeReason: null, claims,
    hunks: { ...row.hunks, total: 1, pending: 1, approvalEligible: 1 } };
  await page.route(u => u.pathname === "/api/workspaces/" + FIRST + "/runs",
    route => route.fulfill({ json: { items: [run], total: 1 } }));
  await page.route(u => u.pathname === "/api/runs/" + id, route => route.fulfill({ json: {
    ...detail, run: { ...detail.run, state: "awaiting_approval", noChangeReason: null },
    page: { ...detail.page, title: "Booking a workshop", path: "/workshops" },
    hunks: [{ id: "pass", ordinal: 0, hunkIndex: 0, sectionHeading: "Passes", anchor: "passes", changeType: "update_stats",
      originalText: "Workshop passes last three weeks.", proposedText: text, editedText: null, effectiveText: text,
      rationale: "Update validity", evidenceSignals: [], citedUrls: [], riskLevel: "low", invariantsPassed: true,
      invariantViolations: [], cannibalization: [], reviewStatus: "pending", rejectionReason: null, rejectionNote: null,
      claims: [{ id: "pass-length", claim: text, claimType: "other", status: "verified", factId: null,
        sourceUrl: "https://oak.example/terms", evidenceSnippet: quote, evidenceVerbatim: true, downgradedFrom: null,
        origin: "llm", reasoning: "The period matches.", verifierModel: "mock", fact: null }],
      claimSummary: claims, judgeVerdict: null, linkAudit: [], textDiff: "",
      section: { diff: "", sectionAnchor: "passes", applyError: null },
      approvalEligibility: { eligible: true, reasons: [], warnings: [] }, createdAt: row.createdAt }],
    claimSummary: claims, approval: { ...detail.approval, eligible: 1, pending: 1, eligibleHunkIds: ["pass"] },
  } satisfies RunDetail }));
  await page.setViewportSize({ width: 320, height: 840 });
  await page.goto("/#/inbox/" + id + "?ws=" + FIRST);
  const warning = page.getByTestId("restriction-warning");
  await expect(warning).toContainText("cannot be resold");
  await expect(page.getByTestId("claim")).toHaveCount(0);
  await warning.getByRole("button", { name: "Show this quote" }).press("Enter");
  await expect(page.getByTestId("claim")).toBeFocused();
  await page.getByRole("button", { name: "Compare wording", exact: true }).press("Enter");
  await expect(page.getByTestId("quote-comparison").locator("mark").first()).toContainText("cannot be resold");
  await page.getByTestId("hunk-card").screenshot({ path: testInfo.outputPath("restriction-320.png") });
  await expect(page.getByTestId("hunk-approve")).toBeEnabled();
  await page.getByTestId("hunk-edit").click();
  await expect(warning).toHaveCount(0);
  await page.getByTestId("hunk-edit-text").press("Escape");
  await expect(warning).toBeVisible();
});
