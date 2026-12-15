/** AEO matrix, dry-run priorities, cost ledger breakdowns and cooldowns. */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { aeoProbeRuns, llmCostLedger, refreshRuns } from "../db/schema.js";
import { AEO_PROMPT_TEXT } from "../refresh/test-fixtures.js";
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

describe("GET /workspaces/:ws/aeo", () => {
  it("returns the latest batch as a prompt × engine-slot × sample matrix plus the aeoSummary", async () => {
    const body = await json<{
      batchId: string;
      batches: { batchId: string; probes: number }[];
      dimensions: { prompts: number; engineSlots: number; samplesPerSlot: number };
      summary: { overall: { mentions: number; runs: number }; topCompetitors: { name: string; runs: number }[]; cost: { costIsEstimate: boolean } };
      matrix: {
        text: string;
        label: string;
        slots: { slot: string; label: string; enginesUsed: string[]; samples: { runIndex: number; brandMentioned: boolean; competitorsMentioned: string[]; answerExcerpt: string }[] }[];
      }[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/aeo`));
    expect(body.batchId).toBe(fx.aeoBatchId);
    expect(body.batches).toEqual([expect.objectContaining({ batchId: fx.aeoBatchId, probes: 6 })]);
    expect(body.dimensions).toEqual({ prompts: 1, engineSlots: 2, samplesPerSlot: 3 });
    expect(body.summary.overall).toMatchObject({ runs: 6, mentions: 1 });
    expect(body.summary.topCompetitors).toEqual([{ name: "Rivalytics", runs: 6 }]);
    expect(body.summary).toMatchObject({ competitorOverlap: [{ name: "Rivalytics", together: 1, withoutBrand: 5 }] });
    expect(body.summary.cost.costIsEstimate).toBe(true);
    const [row] = body.matrix;
    expect(row?.text).toBe(AEO_PROMPT_TEXT);
    expect(row?.label).toBe("1/6");
    expect(row?.slots.map((s) => [s.slot, s.label, s.enginesUsed])).toEqual([
      ["engine_a", "1/3", ["fixture:a"]],
      ["engine_b", "0/3", ["fixture:b"]],
    ]);
    expect(row?.slots[0]?.samples.map((s) => s.runIndex)).toEqual([0, 1, 2]);
    expect(row?.slots[0]?.samples[0]).toMatchObject({ brandMentioned: true, competitorsMentioned: ["Rivalytics"], answerExcerpt: "Acme and Rivalytics are options." });
  });

  it("selects a batch by id; 404 for a foreign batch, 400 for a malformed one", async () => {
    const ok = await json<{ batchId: string }>(await app.request(`/api/workspaces/${fx.workspaceId}/aeo?batchId=${fx.aeoBatchId}`));
    expect(ok.batchId).toBe(fx.aeoBatchId);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/aeo?batchId=${MISSING}`), 404);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/aeo?batchId=x`), 400);
    await json(await app.request(`/api/workspaces/${MISSING}/aeo`), 404);
  });
});

describe("GET /workspaces/:ws/priorities", () => {
  it("ranks candidates without creating runs and labels the GSC mode", async () => {
    const count = async () =>
      (await db.select({ n: sql<number>`count(*)::int` }).from(refreshRuns).where(eq(refreshRuns.workspaceId, fx.workspaceId)))[0]!.n;
    const before = await count();
    const body = await json<{
      dryRun: boolean;
      gscMode: string;
      gscModeLabel: string;
      aeoBatchId: string;
      selected: { pageId: string }[];
      ranked: { pageId: string; breakdown: { excluded: boolean; exclusionReasons: string[] } }[];
      warnings: string[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/priorities?limit=2`));
    expect(await count()).toBe(before);
    expect(body).toMatchObject({ dryRun: true, gscMode: "fixture_replay", gscModeLabel: "Fixture Replay", aeoBatchId: fx.aeoBatchId });
    expect(body.ranked).toHaveLength(4); // the fixture has four editorial pages
    const target = body.ranked.find((r) => r.pageId === fx.targetPageId)!;
    expect(target.breakdown.exclusionReasons).toEqual([`active_run:awaiting_approval:${fx.runId}`]);
    const decay = body.ranked.find((r) => r.pageId === fx.contentDecayPageId)!;
    expect(decay.breakdown.exclusionReasons.some((r) => r.startsWith("cooldown_until:"))).toBe(true);
    expect(body.selected.every((s) => s.pageId !== fx.targetPageId && s.pageId !== fx.contentDecayPageId)).toBe(true);
  });

  it("uses the same successful AEO evidence as a refresh when the newest check entirely failed", async () => {
    const [sample] = await db.select().from(aeoProbeRuns).where(eq(aeoProbeRuns.batchId, fx.aeoBatchId)).limit(1);
    const failedId = randomUUID();
    await db.insert(aeoProbeRuns).values({ ...sample!, id: randomUUID(), batchId: failedId, createdAt: new Date(),
      status: "error", error: "engine offline", answer: "", brandMentioned: false, brandCited: false });
    try {
      const url = `/api/workspaces/${fx.workspaceId}/priorities?limit=1`;
      expect(await json(await app.request(url))).toMatchObject({ aeoBatchId: fx.aeoBatchId, aeoPromptsUsed: 1 });
      expect(await json(await app.request(`${url}&batchId=${failedId}`))).toMatchObject({ aeoBatchId: failedId, aeoPromptsUsed: 0 });
    } finally {
      await db.delete(aeoProbeRuns).where(eq(aeoProbeRuns.batchId, failedId));
    }
  });

  it("memoizes the ranking until any input changes (or fresh=true)", async () => {
    type P = { cached: boolean; ranked: { pageId: string; breakdown: { exclusionReasons: string[] } }[] };
    const url = `/api/workspaces/${fx.workspaceId}/priorities?limit=3`;
    await json<P>(await app.request(url));
    expect((await json<P>(await app.request(url))).cached).toBe(true);
    expect((await json<P>(await app.request(`${url}&fresh=true`))).cached).toBe(false);

    // A run transition changes the fingerprint: the active-run exclusion must disappear immediately.
    await db.update(refreshRuns).set({ state: "rejected", updatedAt: new Date() }).where(eq(refreshRuns.id, fx.runId));
    try {
      const after = await json<P>(await app.request(url));
      expect(after.cached).toBe(false);
      expect(after.ranked.find((r) => r.pageId === fx.targetPageId)?.breakdown.exclusionReasons).toEqual([]);
    } finally {
      await db.update(refreshRuns).set({ state: "awaiting_approval", updatedAt: new Date() }).where(eq(refreshRuns.id, fx.runId));
    }
  });

  it("validates limit and batchId", async () => {
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/priorities?limit=0`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/priorities?batchId=${MISSING}`), 404);
    await json(await app.request(`/api/workspaces/${MISSING}/priorities`), 404);
  });
});

describe("GET /workspaces/:ws/costs", () => {
  type Group = { key: string | null; label: string; calls: number; failedCalls: number; costUsd: number; costIsEstimate: boolean; cacheReadTokens: number; cacheWriteTokens: number; meta: Record<string, unknown> };
  type Costs = { groupBy: string; totals: { calls: number; costUsd: number; estimatedUsd: number; reportedUsd: number; failedCalls: number; cacheReadTokens: number }; groups: Group[] };
  const costs = async (q: string) => json<Costs>(await app.request(`/api/workspaces/${fx.workspaceId}/costs${q}`));

  it("groups by purpose by default with totals, estimate split and cache tokens", async () => {
    const body = await costs("");
    expect(body.groupBy).toBe("purpose");
    expect(body.totals).toMatchObject({ calls: 5, costUsd: 0.067, estimatedUsd: 0.001, reportedUsd: 0.066, failedCalls: 1, zeroTokenCalls: 0, cacheReadTokens: 4000 });
    expect(body.groups.map((g) => g.key)).toEqual(["judge", "brand_fact_extract", "draft_hunks", "verify_claims", "aeo_probe"]);
    expect(body.groups.find((g) => g.key === "aeo_probe")).toMatchObject({ costIsEstimate: true });
    expect(body.groups.find((g) => g.key === "brand_fact_extract")).toMatchObject({ failedCalls: 1 });
  });

  it("separates entries with no token counts from failed attempts with recorded usage", async () => {
    const [entry] = await db.insert(llmCostLedger).values({
      workspaceId: fx.workspaceId, refreshRunId: fx.runId, purpose: "draft_hunks", provider: "mock",
      engine: "mock", model: "fixture", success: false, error: "interrupted", latencyMs: 1,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, costIsEstimate: true,
    }).returning({ id: llmCostLedger.id });
    try {
      const report = await costs("?groupBy=run");
      expect(report.totals).toMatchObject({ calls: 6, failedCalls: 2, zeroTokenCalls: 1 });
      expect(report.groups.find(g => g.key === fx.runId)).toMatchObject({ calls: 4, zeroTokenCalls: 1 });
    } finally {
      await db.delete(llmCostLedger).where(eq(llmCostLedger.id, entry!.id));
    }
  });

  it("groups by page, prompt and run (unattributed bucket last)", async () => {
    const byPage = await costs("?groupBy=page");
    expect(byPage.groups.map((g) => [g.key, g.calls])).toEqual([
      [fx.targetPageId, 3],
      [null, 2],
    ]);
    expect(byPage.groups[0]?.meta).toMatchObject({ path: "/blogs/answer-engine-optimization-guide" });

    const byPrompt = await costs("?groupBy=prompt");
    expect(byPrompt.groups.map((g) => [g.key, g.label, g.calls])).toEqual([
      [fx.aeoPromptId, AEO_PROMPT_TEXT, 1],
      [null, "(not an AEO probe)", 4],
    ]);

    const byRun = await costs("?groupBy=run");
    expect(byRun.groups[0]).toMatchObject({ key: fx.runId, calls: 3, costUsd: 0.046, meta: { state: "awaiting_approval" } });

    const future = await costs("?since=2999-01-01");
    expect(future.totals.calls).toBe(0);
    expect(future.groups).toEqual([]);
  });

  it("400s on an unknown groupBy or bad since", async () => {
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/costs?groupBy=model`), 400);
    await json(await app.request(`/api/workspaces/${fx.workspaceId}/costs?since=yesterday`), 400);
    await json(await app.request(`/api/workspaces/${MISSING}/costs`), 404);
  });
});

describe("GET /workspaces/:ws/cooldowns", () => {
  it("lists published pages with cooldown windows and explicit overrides", async () => {
    const body = await json<{
      cooldownDays: number;
      active: number;
      items: { pageId: string; inCooldown: boolean; daysRemaining: number; cooldownEndsAt: string }[];
      overrides: { runId: string }[];
    }>(await app.request(`/api/workspaces/${fx.workspaceId}/cooldowns`));
    expect(body.cooldownDays).toBe(28);
    expect(body.active).toBe(1);
    expect(body.items).toEqual([expect.objectContaining({ pageId: fx.contentDecayPageId, inCooldown: true, daysRemaining: 25 })]);
    expect(body.overrides.map((o) => o.runId)).toEqual([fx.publishedRunId]);
    await json(await app.request(`/api/workspaces/${MISSING}/cooldowns`), 404);
  });
});
