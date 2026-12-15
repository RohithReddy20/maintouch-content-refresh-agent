/** Approval Inbox reads: run list + run detail (hunks, claims, verdicts, diffs, gate) + steps + publications. */
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { pages, refreshHunks, refreshRuns } from "../db/schema.js";
import { SNIPPETS } from "../refresh/test-fixtures.js";
import { cleanupApiFixture, json, seedApiFixture, testApp, type SeededApiFixture } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
const MISSING = "00000000-0000-4000-8000-000000000000";
let fx: SeededApiFixture;

beforeAll(async () => {
  fx = await seedApiFixture(db);
});

afterAll(async () => {
  await cleanupApiFixture(db, fx);
  await closeDb();
});

interface RunListItem {
  id: string;
  state: string;
  page: { id: string; url: string; title: string };
  priorityScore: number | null;
  hunks: { total: number; pending: number; approvalEligible: number | null; judgeRejects: number; invariantFailures: number };
  claims: { verified: number; needs_review: number; ungrounded: number };
  eval: { overallScore: number; passed: boolean } | null;
  costUsd: number;
  costIsEstimate: boolean;
  createdAt: string;
}

describe("GET /workspaces/:ws/runs", () => {
  it("pages tied dates and searches literal website titles and paths, including beyond the last page", async () => {
    const other = await seedApiFixture(db);
    const [original] = await db.select({ title: pages.title, path: pages.path }).from(pages).where(eq(pages.id, fx.targetPageId));
    const createdAt = new Date();
    const ids = Array.from({ length: 53 }, () => crypto.randomUUID()).sort();
    const search = async (q: string, offset = 0, ws = fx.workspaceId) => json<{ total: number; items: RunListItem[] }>(
      await app.request(`/api/workspaces/${ws}/runs?state=no_changes&q=${encodeURIComponent(q)}&offset=${offset}`));
    try {
      await db.update(pages).set({ title: "SAMPLE 65% off", path: "/sales/a_b" }).where(eq(pages.id, fx.targetPageId));
      await db.insert(refreshRuns).values(ids.map(id => ({
        id, workspaceId: fx.workspaceId, pageId: fx.targetPageId, trigger: "manual" as const, state: "no_changes" as const, createdAt,
      })));
      for (const term of ["sample", "%", "_", "/SALES/"]) {
        const first = await search(term);
        const second = await search(term, 50);
        expect(first.total).toBe(53);
        expect(first.items).toHaveLength(50);
        expect([...first.items, ...second.items].map(row => row.id)).toEqual(ids);
      }
      expect(await search("Sample", 100)).toMatchObject({ total: 53, items: [] });
      expect((await search("Sample", 0, other.workspaceId)).total).toBe(0);
      expect((await search("65%_")).total).toBe(0);
      expect((await search("a\\b")).total).toBe(0);
      await json(await app.request(`/api/workspaces/${fx.workspaceId}/runs?q=${"x".repeat(201)}`), 400);
    } finally {
      await db.delete(refreshRuns).where(inArray(refreshRuns.id, ids));
      await db.update(pages).set(original!).where(eq(pages.id, fx.targetPageId));
      await cleanupApiFixture(db, other);
    }
  });

  it("filters a bounded list of run IDs within the requested workspace", async () => {
    const list = (suffix: string) => app.request(`/api/workspaces/${fx.workspaceId}/runs?ids=${suffix}`);
    const selected = await json<{ items: { id: string }[]; total: number }>(await list(`${fx.runId},${MISSING}`));
    expect(selected.items.map((r) => r.id)).toEqual([fx.runId]);
    expect(selected.total).toBe(1);
    expect((await json<{ items: unknown[] }>(await list(MISSING))).items).toEqual([]);
    await json(await list(""), 400);
    await json(await list("invalid"), 400);
    await json(await list(Array(201).fill(fx.runId).join(",")), 400);
  });

  it("lists runs with page, hunk/claim counts, eval, gate and cost", async () => {
    const body = await json<{ items: RunListItem[]; total: number }>(await app.request(`/api/workspaces/${fx.workspaceId}/runs`));
    expect(body.total).toBe(2);
    const run = body.items.find((r) => r.id === fx.runId)!;
    expect(run).toMatchObject({
      state: "awaiting_approval",
      page: { id: fx.targetPageId, url: fx.site.urls.target },
      priorityScore: fx.priority.total,
      hunks: { total: 3, pending: 3, approvalEligible: 1, judgeRejects: 1, invariantFailures: 1 },
      claims: { verified: 2, needs_review: 0, ungrounded: 1 },
      eval: { overallScore: 4.17, passed: false },
      costUsd: 0.046,
    });
    expect(run.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The badge is only computed at the gate.
    expect(body.items.find((r) => r.id === fx.publishedRunId)?.hunks.approvalEligible).toBeNull();
  });

  it("filters by state (csv) and trigger", async () => {
    const awaiting = await json<{ items: RunListItem[] }>(await app.request(`/api/workspaces/${fx.workspaceId}/runs?state=awaiting_approval`));
    expect(awaiting.items.map((r) => r.id)).toEqual([fx.runId]);
    const both = await json<{ total: number }>(await app.request(`/api/workspaces/${fx.workspaceId}/runs?state=awaiting_approval,published&trigger=manual`));
    expect(both.total).toBe(2);
    const none = await json<{ total: number }>(await app.request(`/api/workspaces/${fx.workspaceId}/runs?trigger=schedule`));
    expect(none.total).toBe(0);
  });

  it("400s on unknown states/triggers, 404s on unknown workspace", async () => {
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/runs?state=awaiting_approval,bogus`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/runs?trigger=cron`), 400);
    await json(await app.request(`/api/workspaces/${MISSING}/runs`), 404);
  });
});

interface HunkDetail {
  id: string;
  ordinal: number;
  anchor: string;
  reviewStatus: string;
  effectiveText: string;
  claims: { claim: string; status: string; sourceUrl: string | null; evidenceSnippet: string | null; fact: { id: string; statement: string; sourceUrl: string } | null }[];
  judgeVerdict: { verdict: string; reasonCode: string | null } | null;
  invariantViolations: string[];
  linkAudit: { href: string }[];
  textDiff: string;
  section: { diff: string | null; sectionAnchor: string | null; applyError: unknown };
  approvalEligibility: { eligible: boolean; reasons: string[]; warnings: string[] };
}

interface RunDetail {
  run: { id: string; state: string };
  page: { id: string; url: string; snapshotChangedSinceRun: boolean; cooldown: { inCooldown: boolean } };
  priority: { score: number; breakdown: { aeoGap: number } };
  draft: { summary: string; targetQueries: string[]; cannibalization: { targetQueryConflicts: { competingUrl: string; severity: string }[] }; linkAudit: unknown[] };
  hunks: HunkDetail[];
  pageDiff: { diff: string; includedHunkIds: string[]; appliedHunkIds: string[]; applyErrors: unknown[] };
  claimSummary: Record<string, number>;
  eval: { overallScore: number; scores: { dimension: string; score: number }[]; gateReasons: string[]; passed: boolean } | null;
  approval: { eligibleHunkIds: string[]; eligible: number; blocked: number; pending: number; policy: string };
  steps: { step: string; status: string; durationMs: number }[];
  publications: unknown[];
  versions: unknown[];
  cost: { totalUsd: number; byPurpose: { purpose: string; calls: number; cacheReadTokens: number }[] };
}

describe("GET /runs/:runId", () => {
  it("returns the full inbox view of a run", async () => {
    const d = await json<RunDetail>(await app.request(`/api/runs/${fx.runId}`));
    expect(d.run).toMatchObject({ id: fx.runId, state: "awaiting_approval" });
    expect(d.page).toMatchObject({ id: fx.targetPageId, snapshotChangedSinceRun: false, cooldown: { inCooldown: false } });
    expect(d.priority.breakdown.aeoGap).toBe(0.8);
    expect(d.draft.targetQueries).toEqual(["answer engine optimization guide"]);
    expect(d.draft.cannibalization.targetQueryConflicts).toEqual([
      expect.objectContaining({ competingUrl: fx.site.urls.aeoChecklist, severity: "block" }),
    ]);

    expect(d.hunks.map((h) => h.ordinal)).toEqual([0, 1, 2]);
    const [h0, h1, h2] = d.hunks as [HunkDetail, HunkDetail, HunkDetail];

    // Claims carry source URL + evidence; a fact-backed claim resolves the fact.
    expect(h0.claims).toHaveLength(2);
    const factClaim = h0.claims.find((c) => c.fact)!;
    expect(factClaim.fact).toMatchObject({ id: fx.factId, sourceUrl: fx.site.urls.platform });
    expect(factClaim.evidenceSnippet).toBe(SNIPPETS.platformFact);
    expect(h2.claims).toEqual([expect.objectContaining({ status: "ungrounded" })]);

    // Judge verdicts mapped per hunk.
    expect(h0.judgeVerdict?.verdict).toBe("accept");
    expect(h1.judgeVerdict).toMatchObject({ verdict: "reject", reasonCode: "too_aggressive" });

    // Observer gate per hunk — D's shared runApprovalEligibility (the function bulkApprove uses) + our warnings.
    expect(h0.approvalEligibility).toEqual({ eligible: true, reasons: [], warnings: [] });
    expect(h1.approvalEligibility).toMatchObject({ eligible: false, reasons: [expect.stringMatching(/^judge verdict "reject" \(too_aggressive\)/)] });
    expect(h2.approvalEligibility.eligible).toBe(false);
    expect(h2.approvalEligibility.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/^1 ungrounded claim/)]));
    expect(h2.approvalEligibility.warnings).toEqual(["judge_revise"]);
    expect(d.approval).toMatchObject({
      source: "feedback.runApprovalEligibility",
      error: null,
      eligibleHunkIds: [fx.hunkIds[0]],
      bulkApprovableHunkIds: [fx.hunkIds[0]],
      eligible: 1,
      blocked: 2,
      pending: 3,
    });

    // Per-hunk section diff + text diff; link audit from the drafting output.
    expect(h0.section.applyError).toBeNull();
    expect(h0.section.sectionAnchor).toBe("what-is-answer-engine-optimization");
    expect(h0.section.diff).toContain("--- a//blogs/answer-engine-optimization-guide#what-is-answer-engine-optimization");
    expect(h0.section.diff).toContain("+**Which tools help keep content fresh for AI search?**");
    expect(h1.section.diff).toContain(`-Search is shifting from ten blue links to direct answers. ${SNIPPETS.intro2024}`);
    expect(h0.textDiff).toContain("@@");
    expect(h0.claims[0]).toMatchObject({ sourceCrawledAt: expect.stringMatching(/^\d{4}-/) });
    expect(h0.linkAudit).toEqual([expect.objectContaining({ href: fx.site.urls.platform })]);

    // Page-level diff over all non-rejected hunks.
    expect(d.pageDiff.applyErrors).toEqual([]);
    expect(d.pageDiff.appliedHunkIds).toEqual(fx.hunkIds);
    expect(d.pageDiff.diff).toContain("+Search is shifting from ten blue links to direct answers. Many marketing teams still rely");

    expect(d.claimSummary).toEqual({ verified: 2, needs_review: 0, ungrounded: 1 });
    expect(d.eval).toMatchObject({ overallScore: 4.17, passed: false, gateReasons: ["1 ungrounded claim", "judge rejected hunk 1"] });
    expect(d.eval?.scores).toHaveLength(6);
    expect(d.steps.map((s) => s.step)).toEqual(["queued", "crawling", "prioritizing", "drafting", "verifying_claims", "evaluating"]);
    expect(d.cost.totalUsd).toBe(0.046);
    expect(d.cost.byPurpose.map((p) => p.purpose)).toEqual(["draft_hunks", "judge", "verify_claims"]);
    expect(d.cost.byPurpose[0]).toMatchObject({ calls: 1, cacheReadTokens: 800 });
  });

  it("rechecks waiting drafts on read and blocks the same missed claim during bulk approval", async () => {
    const id = fx.hunkIds[0]!;
    const [original] = await db.select().from(refreshHunks).where(eq(refreshHunks.id, id));
    const claim = "Experience is the gap most AI drafts leave open.";
    await db.update(refreshHunks).set({ proposedText: original!.proposedText + " " + claim }).where(eq(refreshHunks.id, id));
    try {
      const path = "/api/runs/" + fx.runId;
      const d = await json<RunDetail>(await app.request(path));
      expect(d.hunks[0]!.claims.at(-1)).toMatchObject({ claim, status: "needs_review", origin: "deterministic", fact: null });
      expect(d.hunks[0]!.approvalEligibility).toMatchObject({ eligible: false, warnings: ["needs_review_claims:1"] });
      const list = await json<{ items: RunListItem[] }>(await app.request("/api/workspaces/" + fx.workspaceId + "/runs"));
      const item = list.items.find((r) => r.id === fx.runId)!;
      expect(item.hunks.approvalEligible).toBe(0);
      expect(item.claims).toEqual({ verified: 2, needs_review: 1, ungrounded: 1 });
      expect(item.claims).toEqual(d.claimSummary);
      const result = await json<{ approved: string[]; refused: { hunkId: string; reasons: string[] }[] }>(
        await app.request(path + "/bulk-approve", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hunkIds: [id] }),
        }),
      );
      expect(result.approved).toEqual([]);
      expect(result.refused).toEqual([{ hunkId: id, reasons: ["1 claim(s) need review"] }]);
      const again = await json<RunDetail>(await app.request(path));
      expect(again.hunks[0]!.claims).toEqual(d.hunks[0]!.claims);
    } finally {
      await db.update(refreshHunks).set({ proposedText: original!.proposedText, reviewStatus: "pending" }).where(eq(refreshHunks.id, id));
    }
  });

  it("uses edited text and skips rejected hunks in the page diff", async () => {
    await db.update(refreshHunks).set({ reviewStatus: "rejected", rejectionReason: "too_aggressive" }).where(eq(refreshHunks.id, fx.hunkIds[1]!));
    await db
      .update(refreshHunks)
      .set({ reviewStatus: "edited", editedText: "Acme watches your existing pages and suggests refreshes when rankings decay." })
      .where(eq(refreshHunks.id, fx.hunkIds[2]!));
    try {
      const d = await json<RunDetail>(await app.request(`/api/runs/${fx.runId}`));
      expect(d.pageDiff.includedHunkIds).toEqual([fx.hunkIds[0], fx.hunkIds[2]]);
      expect(d.pageDiff.diff).not.toContain("direct answers. Many marketing teams");
      expect(d.pageDiff.diff).toContain("+Acme watches your existing pages");
      expect(d.hunks[2]?.effectiveText).toBe("Acme watches your existing pages and suggests refreshes when rankings decay.");
      expect(d.approval.pending).toBe(1);
      expect(d.hunks[2]).toMatchObject({ claims: [], judgeVerdict: null, approvalEligibility: { eligible: false } });
      expect(d.eval).toBeNull();
      expect(d.claimSummary.ungrounded).toBe(0);
    } finally {
      await db.update(refreshHunks).set({ reviewStatus: "pending", rejectionReason: null, editedText: null }).where(eq(refreshHunks.refreshRunId, fx.runId));
    }
  });

  it("serves the published run with its publication + versions", async () => {
    const d = await json<RunDetail>(await app.request(`/api/runs/${fx.publishedRunId}`));
    expect(d.run.state).toBe("published");
    expect(d.hunks).toEqual([]);
    expect(d.eval).toBeNull();
    expect(d.publications).toEqual([expect.objectContaining({ id: fx.publicationId, status: "published", externalRef: "abc123" })]);
    expect(d.versions).toHaveLength(3);
  });

  it("400s on a malformed id, 404s on an unknown run", async () => {
    await json(await app.request("/api/runs/123"), 400);
    await json(await app.request(`/api/runs/${MISSING}`), 404);
  });
});

describe("GET /runs/:runId/steps and /publications", () => {
  it("returns the step timeline with inputs/outputs", async () => {
    const body = await json<{ state: string; steps: { step: string; output: unknown; input: unknown }[] }>(
      await app.request(`/api/runs/${fx.runId}/steps`),
    );
    expect(body.state).toBe("awaiting_approval");
    expect(body.steps).toHaveLength(6);
    expect(body.steps[3]).toMatchObject({ step: "drafting", input: { fixture: true } });
    expect(body.steps[3]?.output).toHaveProperty("linkAudit");
    await json(await app.request(`/api/runs/${MISSING}/steps`), 404);
  });

  it("lists publications for a run", async () => {
    const body = await json<{ items: { id: string }[] }>(await app.request(`/api/runs/${fx.publishedRunId}/publications`));
    expect(body.items.map((p) => p.id)).toEqual([fx.publicationId]);
    await json(await app.request(`/api/runs/${MISSING}/publications`), 404);
  });
});
