/**
 * MUTATING, on the disposable clone from global setup only (never the seeded workspace: mutating requests that name
 * a seeded id are aborted in the browser and fail the test). Serial: each step builds on the previous one.
 *
 *   1. reject one pending hunk with a reason → toast linking to the proposed rule
 *   2. accept that rule on the Brand view → brand profile v2
 *   3. bulk-approve a run with eligible hunks (picked from GET /api/runs/:id)
 *   4. publish it through the github_pr adapter (preview shows a diff) → `published` over SSE, commit SHA shown
 *   5. roll it back → revert SHA shown; the clone's git mirror holds the merge and the revert commits
 */
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { APIRequestContext, Page } from "@playwright/test";
import { REJECTION_REASONS, type RejectionReason } from "@maintouch/shared";
import { mirrorOrigin } from "../../api/src/scripts/lib/workspace-clone.js";
import { cloneState, SEEDED_WORKSPACE_ID } from "./env";
import { apiGet, expect, openView, test, type BrowserGuard } from "./fixtures";

const execFileP = promisify(execFile);

interface HunkView {
  id: string;
  ordinal: number;
  reviewStatus: "pending" | "approved" | "rejected" | "edited";
  claims: { status: string }[];
  judgeVerdict: { verdict: string; reasonCode: string | null } | null;
  approvalEligibility: { eligible: boolean; reasons: string[] };
}

interface RunDetail {
  run: { id: string; state: string };
  hunks: HunkView[];
  approval: { bulkApprovableHunkIds: string[] };
  pageDiff: { applyErrors: unknown[] };
  publications: { id: string; status: string; adapterType: string; externalRef: string | null; rollbackRef: string | null }[];
}

interface RuleView {
  id: string;
  status: string;
  sourceHunkId: string | null;
}

test.describe.configure({ mode: "serial" });
test.use({
  // Lazy: spec files may be loaded (to list tests) before global setup has created the clone.
  protectedIds: async ({}, use) => use([SEEDED_WORKSPACE_ID, ...cloneState().seededRunIds]),
  expectedApiErrors: [{ status: 422, method: "GET", url: /\/api\/runs\/[^/]+\/preview(\?|$)/, reason: "preview refuses while nothing is approved" }],
});

/** Carried between the serial steps. */
const flow: { rejected?: { runId: string; hunkId: string; ruleId: string }; publishRunId?: string; mergeSha?: string; revertSha?: string } = {};

const runDetail = (request: APIRequestContext, runId: string) => apiGet<RunDetail>(request, `/runs/${runId}`);

async function openRun(page: Page, runId: string, filter: "awaiting_approval" | "published" | "all" = "awaiting_approval") {
  await openView(page, "inbox", cloneState().workspaceId);
  await page.getByTestId(`run-filter-${filter}`).click();
  await page.locator(`[data-testid="run-item"][data-run-id="${runId}"]`).click();
  const review = page.locator(`[data-testid="review-workspace"][data-run-id="${runId}"]`);
  await expect(review).toBeVisible();
  return review;
}

/** Same choice as m2-smoke: the reason that matches why the hunk is blocked. */
function reasonFor(h: HunkView): RejectionReason {
  if (h.claims.some((c) => c.status === "ungrounded")) return "unverified_claim";
  if (h.approvalEligibility.reasons.some((r) => /locked_content/.test(r))) return "locked_cta_touched";
  const code = h.judgeVerdict?.reasonCode;
  if (code && (REJECTION_REASONS as readonly string[]).includes(code)) return code as RejectionReason;
  return "unverified_claim";
}

async function waitForSse(guard: BrowserGuard, match: (e: Record<string, unknown>) => boolean, what: string, timeout: number) {
  await expect.poll(async () => (await guard.sseEvents()).some(match), { message: `SSE: ${what}`, timeout }).toBe(true);
}

test("1. reject a pending hunk with a reason → toast links to the proposed rule", async ({ page, request }) => {
  const { workspaceId: WS, awaitingRunIds } = cloneState();
  // A blocked (ineligible) pending hunk in a run that keeps other hunks; else the last pending hunk of the largest run.
  const details = await Promise.all(awaitingRunIds.map((id) => runDetail(request, id)));
  const candidates = details.flatMap((d) =>
    d.hunks.filter((h) => h.reviewStatus === "pending").map((h) => ({ d, h, score: (h.approvalEligibility.eligible ? 0 : 10) + d.hunks.length })),
  );
  candidates.sort((a, b) => b.score - a.score);
  const pick = candidates[0];
  expect(pick, "an awaiting clone run with a pending hunk").toBeTruthy();
  const { d, h } = pick!;
  const reason = reasonFor(h);
  const note = `e2e: rejected hunk ${h.ordinal} (${reason}) to exercise the feedback loop.`;

  const review = await openRun(page, d.run.id);
  const card = review.locator(`[data-testid="hunk-card"][data-hunk-id="${h.id}"]`);
  await expect(card).toHaveAttribute("data-status", "pending");
  await card.getByTestId("hunk-reject").click();
  await card.getByTestId("reject-reason").selectOption(reason);
  await card.getByTestId("reject-note").fill(note);
  await card.getByTestId("reject-submit").click();
  await expect(card).toHaveAttribute("data-status", "rejected");

  const rules = await apiGet<{ items: RuleView[] }>(request, `/workspaces/${WS}/rules?status=pending`);
  const rule = rules.items.find((r) => r.sourceHunkId === h.id);
  expect(rule, "the rejection proposed a pending rule").toBeTruthy();

  const link = page.getByTestId("toast").getByTestId("toast-link");
  await expect(link.first()).toBeVisible();
  const hrefs = await link.evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
  expect(hrefs.some((href) => href.includes("#/brand") && href.includes(rule!.id)), `toast-link → the proposed rule ${rule!.id}; got ${hrefs.join(", ")}`).toBe(
    true,
  );
  flow.rejected = { runId: d.run.id, hunkId: h.id, ruleId: rule!.id };
});

test("2. accept the proposed rule → brand profile v2", async ({ page, request }) => {
  expect(flow.rejected, "step 1 proposed a rule").toBeTruthy();
  const { ruleId } = flow.rejected!;
  const WS = cloneState().workspaceId;
  await openView(page, "brand", WS);
  const sections = page.getByRole("navigation", { name: "Brand sections" });
  await sections.getByRole("link", { name: /Brand profile/ }).click();
  const versions = page.getByTestId("brand-version");
  await expect(versions.first()).toBeVisible();
  const before = await versions.count();
  await sections.getByRole("link", { name: /Proposed rules/ }).click();

  const rule = page.locator(`[data-testid="rule-item"][data-rule-id="${ruleId}"]`);
  await expect(rule).toHaveAttribute("data-status", "pending");
  await rule.getByTestId("rule-accept").click();
  await expect(page.getByTestId("toast").filter({ hasText: /Rule accepted/ })).toBeVisible();
  // The queue shows pending rules by default, so the accepted rule leaves it; it is listed under "Accepted".
  await expect(rule).toHaveCount(0);
  await page.getByTestId("rule-filter-accepted").click();
  await expect(rule).toHaveAttribute("data-status", "accepted");
  await sections.getByRole("link", { name: /Brand profile/ }).click();
  await expect(versions).toHaveCount(before + 1);
  await expect(versions.filter({ hasText: /\bv2\b/ })).toHaveCount(1);

  const api = await apiGet<{ items: { version: number; active: boolean }[] }>(request, `/workspaces/${WS}/brand/versions`);
  expect(api.items.find((v) => v.active)?.version).toBe(2);
});

test("3. bulk-approve a run with eligible hunks", async ({ page, request }) => {
  // Eligibility is re-read now: the rule accepted in step 2 joins the live gate.
  const details = await Promise.all(cloneState().awaitingRunIds.map((id) => runDetail(request, id)));
  const pick = details
    .filter((d) => d.run.state === "awaiting_approval" && d.approval.bulkApprovableHunkIds.length > 0 && d.pageDiff.applyErrors.length === 0)
    .sort((a, b) => b.approval.bulkApprovableHunkIds.length - a.approval.bulkApprovableHunkIds.length)[0];
  expect(pick, "an awaiting clone run with bulk-approvable hunks").toBeTruthy();
  const runId = pick!.run.id;
  const approvable = pick!.approval.bulkApprovableHunkIds;

  const review = await openRun(page, runId);
  await page.getByTestId("bulk-approve").click();
  await expect(page.getByTestId("bulk-result")).toBeVisible();
  for (const id of approvable) await expect(review.locator(`[data-testid="hunk-card"][data-hunk-id="${id}"]`)).toHaveAttribute("data-status", "approved");

  const after = await runDetail(request, runId);
  expect(after.hunks.filter((h) => h.reviewStatus === "approved").map((h) => h.id).sort()).toEqual([...approvable].sort());
  flow.publishRunId = runId;
});

test("4. publish through github_pr → published over SSE, commit SHA shown", async ({ page, request, guard }) => {
  test.setTimeout(240_000);
  expect(flow.publishRunId, "step 3 approved a run").toBeTruthy();
  const runId = flow.publishRunId!;
  await openRun(page, runId);

  await page.getByTestId("publish-open").click();
  const modal = page.getByTestId("publish-modal");
  await expect(modal).toBeVisible();
  await modal.getByTestId("publish-adapter-github_pr").click();
  const preview = modal.getByTestId("publish-preview");
  await expect(preview).toContainText("@@");
  // innerText keeps the rendered line breaks (textContent of the per-line elements does not): at least one added line.
  expect(await preview.innerText()).toMatch(/(^|\n)\+(?!\+\+)/);
  if (await modal.getByTestId("leave-out-unfinished").count()) {
    await expect(modal.getByTestId("publish-confirm")).toBeDisabled();
    await modal.getByTestId("leave-out-unfinished").check();
  }
  await modal.getByTestId("publish-confirm").click();

  await waitForSse(guard, (e) => e.type === "run.state" && e.runId === runId && e.to === "published", `run.state → published for ${runId}`, 180_000);
  const detail = await runDetail(request, runId);
  expect(detail.run.state).toBe("published");
  const pub = detail.publications.find((p) => p.status === "published" && p.adapterType === "github_pr");
  expect(pub?.externalRef, "a published github_pr publication with a merge SHA").toMatch(/^[0-9a-f]{40}$/);
  await expect(page.getByTestId("publish-result")).toContainText(pub!.externalRef!.slice(0, 7), { timeout: 30_000 });
  flow.mergeSha = pub!.externalRef!;
});

test("5. roll back → revert SHA shown, merge + revert commits in the git mirror", async ({ page, request, guard }) => {
  test.setTimeout(180_000);
  expect(flow.publishRunId && flow.mergeSha, "step 4 published a run").toBeTruthy();
  const runId = flow.publishRunId!;
  await openRun(page, runId, "published");

  await page.getByTestId("rollback").click();
  await page.getByTestId("rollback-confirm").click();
  await waitForSse(guard, (e) => e.type === "rollback" && e.runId === runId, `rollback event for ${runId}`, 120_000);
  await expect
    .poll(async () => (await runDetail(request, runId)).publications.find((p) => p.externalRef === flow.mergeSha)?.rollbackRef ?? null, { timeout: 60_000 })
    .toMatch(/^[0-9a-f]{40}$/);
  const pub = (await runDetail(request, runId)).publications.find((p) => p.externalRef === flow.mergeSha)!;
  expect(pub.status).toBe("rolled_back");
  await expect(page.getByTestId("rollback-result")).toContainText(pub.rollbackRef!.slice(0, 7), { timeout: 30_000 });
  flow.revertSha = pub.rollbackRef!;

  // The clone's local content mirror: a --no-ff merge of the refresh branch, then its `git revert -m 1` on top.
  const origin = mirrorOrigin(cloneState().workspaceId);
  const git = async (...args: string[]) => (await execFileP("git", ["--git-dir", origin, ...args])).stdout.trim();
  const head = await git("rev-parse", "main");
  expect(head, "main's HEAD is the revert commit").toBe(flow.revertSha);
  const mergeParents = (await git("rev-list", "--parents", "-n", "1", flow.mergeSha!)).split(" ");
  expect(mergeParents, "the publish commit is a two-parent merge").toHaveLength(3);
  expect(await git("log", "-1", "--format=%s", flow.mergeSha!)).toMatch(/^Merge refresh\//);
  const revertMsg = await git("log", "-1", "--format=%B", flow.revertSha);
  expect(revertMsg).toMatch(/^Revert "Merge refresh\//);
  expect(revertMsg).toContain(`This reverts commit ${flow.mergeSha}`);
  const log = await git("log", "--format=%H", "main");
  expect(log.split("\n").slice(0, 2)).toEqual([flow.revertSha, flow.mergeSha]);
});

test("6. record a pricing decision on the clone, reopen it and export its evidence", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openView(page, "brand", cloneState().workspaceId);
  await page.getByRole("link", { name: /Site problems/ }).click();
  const offer = page.getByTestId("finding-offer");
  await offer.getByRole("button", { name: "Review offers" }).click();
  await offer.getByRole("combobox", { name: "Decision for these offers" }).selectOption("unresolved");
  const note = 'Confirm eligibility for the "annual" offer, including renewals';
  await offer.getByLabel("Source or reason").fill(note);
  await offer.getByRole("button", { name: "Save review" }).click();
  await expect(offer.getByText(/Review saved for/)).toBeVisible();
  await page.reload();
  await offer.getByRole("button", { name: "Review offers" }).click();
  await expect(offer.getByText(/Confirm eligibility/)).toBeVisible();
  const exported = page.waitForEvent("download");
  await offer.getByRole("button", { name: "Export CSV" }).click();
  const csv = await readFile(await (await exported).path(), "utf8");
  expect(csv).toContain('"Confirm eligibility for the ""annual"" offer, including renewals"');
  expect(csv.split("\r\n").filter(Boolean)).toHaveLength(41);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
