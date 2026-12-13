import { describe, expect, it } from "vitest";
import {
  activeLocks,
  alertFixView,
  alertImpact,
  alertKindLabel,
  avgRunCost,
  clip,
  buildTimeline,
  clock,
  describeCron,
  evidenceFacts,
  estimateLevel,
  groupAlerts,
  guardFeedback,
  healthSentence,
  isBrandAlert,
  parsePageTarget,
  parseUrlList,
  purposeLabel,
  stageLabel,
  publicationRefs,
  queueTotals,
  runStateTone,
  severityTone,
  severityWord,
  sortBySeverity,
  statusTone,
  stepCells,
  timelineSummary,
  triggerMove,
  usd2,
} from "./console";

const step = (
  s: string,
  status: "running" | "succeeded" | "failed",
  attempt = 1,
  extra: Partial<{ durationMs: number | null; error: string | null; costUsd: number | null; startedAt: string | null }> = {},
) => ({
  id: `${s}-${attempt}`,
  step: s,
  status,
  attempt,
  error: extra.error ?? null,
  costUsd: extra.costUsd ?? 0,
  startedAt: extra.startedAt ?? "2026-12-04T12:00:00.000Z",
  finishedAt: status === "running" ? null : "2026-12-04T12:00:01.000Z",
  durationMs: extra.durationMs === undefined ? 1000 : extra.durationMs,
});

describe("health", () => {
  it("sorts alerts by severity and keeps the API order within a severity", () => {
    const sorted = sortBySeverity([
      { id: "a", severity: "info" },
      { id: "b", severity: "warning" },
      { id: "c", severity: "critical" },
      { id: "d", severity: "warning" },
    ]);
    expect(sorted.map((a) => a.id)).toEqual(["c", "b", "d", "a"]);
  });

  it("groups alerts by kind, worst group first", () => {
    const groups = groupAlerts([
      { id: "1", kind: "gsc_fixture_mode", severity: "info" },
      { id: "2", kind: "cannibalization_cluster", severity: "warning" },
      { id: "3", kind: "cannibalization_cluster", severity: "warning" },
      { id: "4", kind: "runs_failed", severity: "critical" },
      { id: "5", kind: "offer_copy_contradiction", severity: "warning" },
    ]);
    expect(groups.map((g) => [g.kind, g.severity, g.alerts.length])).toEqual([
      ["runs_failed", "critical", 1],
      ["cannibalization_cluster", "warning", 2],
      ["offer_copy_contradiction", "warning", 1],
      ["gsc_fixture_mode", "info", 1],
    ]);
  });

  it("maps status and severity to state marks (review is hollow ochre, info is ink)", () => {
    expect(statusTone("ok")).toBe("ok");
    expect(statusTone("degraded")).toBe("review");
    expect(statusTone("critical")).toBe("bad");
    expect(statusTone("weird")).toBe("idle");
    expect(severityTone("critical")).toBe("bad");
    expect(severityTone("warning")).toBe("review");
    expect(severityTone("info")).toBe("ink");
    expect(severityWord("warning")).toBe("Warning");
  });

  it("routes site-level content findings to the brand view", () => {
    expect(isBrandAlert("offer_copy_contradiction")).toBe(true);
    expect(isBrandAlert("cannibalization_cluster")).toBe(true);
    expect(isBrandAlert("runs_failed")).toBe(false);
  });

  it("sums queue depths and treats a missing engine as null", () => {
    expect(
      queueTotals({
        a: { queued: 1, active: 2, failed: 0, completed: 7, retry: 1 },
        b: { queued: 3, active: 0, failed: 2, completed: 1, retry: 0 },
      }),
    ).toEqual({ queued: 4, active: 2, failed: 2, completed: 8, retry: 1 });
    expect(queueTotals(null)).toBeNull();
  });
});

describe("timeline", () => {
  it("lays out every stage, groups retries and marks the approval gate current", () => {
    const tl = buildTimeline(
      [
        step("crawling", "succeeded"),
        step("prioritizing", "succeeded"),
        step("drafting", "failed", 1, { error: "timeout", durationMs: 600_000 }),
        step("drafting", "succeeded", 2, { costUsd: 0.4 }),
        step("verifying_claims", "succeeded", 1, { costUsd: 0.3 }),
        step("evaluating", "succeeded", 1, { costUsd: 0.6 }),
      ],
      "awaiting_approval",
    );
    expect(tl.map((e) => [e.stage, e.status])).toEqual([
      ["crawling", "succeeded"],
      ["prioritizing", "succeeded"],
      ["drafting", "succeeded"],
      ["verifying_claims", "succeeded"],
      ["evaluating", "succeeded"],
      ["awaiting_approval", "current"],
      ["publishing", "pending"],
    ]);
    const drafting = tl[2]!;
    expect(drafting.attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, "failed"],
      [2, "succeeded"],
    ]);
    expect(drafting.durationMs).toBe(601_000);
    expect(drafting.retried).toBe(true);
    expect(drafting.costUsd).toBeCloseTo(0.4);
  });

  it("marks unreached stages as skipped once the run is terminal", () => {
    const tl = buildTimeline([step("crawling", "succeeded"), step("prioritizing", "failed", 1, { error: "page is locked" })], "failed");
    expect(tl.map((e) => e.status)).toEqual(["succeeded", "failed", "skipped", "skipped", "skipped", "skipped", "skipped"]);
    expect(tl[1]!.lastError).toBe("page is locked");
  });

  it("shows a running step and a rejected or passed gate", () => {
    expect(buildTimeline([step("crawling", "running", 1, { durationMs: null })], "crawling").map((e) => e.status).slice(0, 2)).toEqual([
      "running",
      "pending",
    ]);
    const rejected = buildTimeline([step("evaluating", "succeeded")], "rejected");
    expect(rejected.find((e) => e.stage === "awaiting_approval")!.status).toBe("rejected");
    expect(rejected.find((e) => e.stage === "publishing")!.status).toBe("skipped");
    const published = buildTimeline([step("evaluating", "succeeded"), step("publishing", "succeeded")], "published");
    expect(published.find((e) => e.stage === "awaiting_approval")!.status).toBe("passed");
  });

  it("keeps steps from unknown stages instead of dropping them", () => {
    const tl = buildTimeline([step("crawling", "succeeded"), step("reindexing", "succeeded")], "crawling");
    expect(tl.at(-1)!.stage).toBe("reindexing");
  });

  it("summarizes attempts, retries, failures and wall time", () => {
    const tl = buildTimeline(
      [step("crawling", "succeeded", 1, { durationMs: 3 }), step("drafting", "failed", 1), step("drafting", "succeeded", 2)],
      "drafting",
    );
    expect(timelineSummary(tl)).toEqual({ attempts: 3, retries: 1, failures: 1, durationMs: 2003, costUsd: 0 });
  });
});

describe("costs", () => {
  it("averages attributed run groups only", () => {
    expect(
      avgRunCost([
        { key: "r1", costUsd: 1.5 },
        { key: "r2", costUsd: 1.3 },
        { key: null, costUsd: 9 },
      ]),
    ).toEqual({ avgUsd: 1.4, runs: 2 });
    expect(avgRunCost([{ key: null, costUsd: 9 }])).toBeNull();
    expect(avgRunCost(undefined)).toBeNull();
  });

  it("classifies how much of a row is an estimate", () => {
    expect(estimateLevel({ costIsEstimate: false, allEstimated: false })).toBe("none");
    expect(estimateLevel({ costIsEstimate: true, allEstimated: false })).toBe("partial");
    expect(estimateLevel({ costIsEstimate: true, allEstimated: true })).toBe("all");
  });
});

describe("locks", () => {
  it("keeps only non-terminal runs, which hold the per-page run lock", () => {
    const runs = [
      { id: "1", state: "awaiting_approval" as const },
      { id: "2", state: "published" as const },
      { id: "3", state: "drafting" as const },
      { id: "4", state: "rejected" as const },
      { id: "5", state: "failed" as const },
      { id: "6", state: "no_changes" as const },
    ];
    expect(activeLocks(runs).map((r) => r.id)).toEqual(["1", "3"]);
  });
});

describe("triggers", () => {
  it("parses a URL list from lines, commas and spaces, de-duplicated", () => {
    expect(parseUrlList(" /pricing\nhttps://maintouch.com/blogs/a, /pricing  /blogs/b \n\n")).toEqual([
      "/pricing",
      "https://maintouch.com/blogs/a",
      "/blogs/b",
    ]);
    expect(parseUrlList("   ")).toEqual([]);
  });

  it("reads a page target as an id, a URL or a path", () => {
    expect(parsePageTarget("fe105cf0-fc39-42b2-9d0a-848f9b024a07")).toEqual({ kind: "id", id: "fe105cf0-fc39-42b2-9d0a-848f9b024a07" });
    expect(parsePageTarget("https://maintouch.com/blogs/x/?utm=1")).toEqual({ kind: "path", path: "/blogs/x" });
    expect(parsePageTarget("/blogs/x")).toEqual({ kind: "path", path: "/blogs/x" });
    expect(parsePageTarget("blogs/x")).toEqual({ kind: "path", path: "/blogs/x" });
    expect(parsePageTarget("https://maintouch.com")).toEqual({ kind: "path", path: "/" });
    expect(parsePageTarget("  ")).toBeNull();
    expect(parsePageTarget("https://site.example/blog/x", "https://site.example")).toEqual({ kind: "path", path: "/blog/x" });
    expect(parsePageTarget("https://other.example/blog/x", "https://site.example")).toBeNull();
    expect(parsePageTarget("//other.example/blog/x", "https://site.example")).toBeNull();
    expect(parsePageTarget("file:///etc/example", "https://site.example")).toBeNull();
  });

  it("explains guard refusals with their specific reasons", () => {
    expect(
      guardFeedback({
        status: 422,
        code: "guard_violation",
        message: "refusing to refresh /pricing: page is locked",
        details: { violations: ["page is locked (pricing)", "cooldown: in cooldown until 2026-12-20"] },
      }),
    ).toEqual({
      title: "The refresh guard refused this page",
      lines: ["page is locked (pricing)", "cooldown: in cooldown until 2026-12-20"],
      hint: "Locked pages and paths are never refreshed. Unlock them in Brand & rules if that's intended.",
    });
    expect(
      guardFeedback({ status: 422, code: "guard_violation", message: "m", details: { violations: ["cooldown: in cooldown until 2026-12-20"] } }).hint,
    ).toBe("Tick the cooldown override to refresh this page anyway.");
    const lock = guardFeedback({
      status: 409,
      code: "run_lock",
      message: "every selected page already has an active run",
      details: { skipped: [{ pageId: "p", url: "https://maintouch.com/blogs/a", reasons: ["run_lock: page p already has a run"] }] },
    });
    expect(lock.title).toBe("Every selected page already has an active run");
    expect(lock.lines).toEqual(["/blogs/a: run_lock: page p already has a run"]);
    expect(guardFeedback({ status: 409, code: "run_lock_error", message: "page p already has a non-terminal refresh run" }).title).toBe(
      "This page already has an active run",
    );
    expect(guardFeedback({ status: 409, code: "no_candidates", message: "m", details: { warnings: ["w1"] } }).lines).toEqual(["w1"]);
    expect(guardFeedback({ status: 503, code: "worker_unavailable", message: "engine off" }).title).toBe("The job queue is unavailable");
    expect(guardFeedback({ status: 400, code: "invalid_urls", message: "off-site URL" }).lines).toEqual(["off-site URL"]);
    expect(
      guardFeedback({ status: 400, code: "validation_error", message: "invalid request", details: [{ path: "urls", message: "Too big" }] })
        .lines,
    ).toEqual(["urls: Too big"]);
    expect(guardFeedback({ status: 500, code: "internal_error", message: "boom" })).toEqual({ title: "boom", lines: [], hint: null });
  });
});

describe("publications", () => {
  it("pulls branch, commit, PR URL and revert refs out of the adapter payload", () => {
    expect(
      publicationRefs({
        adapterType: "github_pr",
        externalRef: "abc123",
        rollbackRef: "def456",
        payload: { mode: "local", details: { branch: "refresh/x-1", commitSha: "c0ffee", mergeSha: "abc123" } },
      }),
    ).toEqual({ mode: "local", branch: "refresh/x-1", commitSha: "c0ffee", mergeSha: "abc123", prUrl: null, revertRef: "def456", deliveryRef: null });
    expect(
      publicationRefs({
        adapterType: "github_pr",
        externalRef: "https://github.com/o/r/pull/7",
        rollbackRef: null,
        payload: { mode: "remote", details: { branch: "refresh/x", commitSha: "aa", prUrl: "https://github.com/o/r/pull/7" } },
      }).prUrl,
    ).toBe("https://github.com/o/r/pull/7");
    expect(publicationRefs({ adapterType: "webhook", externalRef: "d-1", rollbackRef: null, payload: null })).toEqual({
      mode: null,
      branch: null,
      commitSha: null,
      mergeSha: null,
      prUrl: null,
      revertRef: null,
      deliveryRef: "d-1",
    });
  });
});

describe("display", () => {
  it("flattens alert evidence into readable facts", () => {
    expect(
      evidenceFacts({
        mode: "fixture_replay",
        rowsBySource: { fixture_replay: 6252, live_oauth: 0 },
        connected: false,
        urls: ["/a", "/b", "/c", "/d", "/e", "/f"],
        links: [{ from: "/a" }, { from: "/b" }],
        empty: [],
        nothing: null,
      }),
    ).toEqual([
      { label: "Mode", value: "fixture_replay" },
      { label: "Rows by source · fixture replay", value: "6,252" },
      { label: "Rows by source · live oauth", value: "0" },
      { label: "Connected", value: "no" },
      { label: "Urls", value: "/a, /b, /c, /d and 2 more" },
      { label: "Links", value: "2 items" },
    ]);
    expect(evidenceFacts(null)).toEqual([]);
    expect(evidenceFacts(["x"])).toEqual([]);
  });

  it("formats clock times and labels", () => {
    expect(clock(null)).toBe("—");
    expect(clock("nope")).toBe("—");
    expect(clock("2026-12-04T12:30:14.465Z")).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(purposeLabel("aeo_probe")).toBe("AEO probes");
    expect(purposeLabel("new_purpose")).toBe("New purpose");
    expect(stageLabel("verifying_claims")).toBe("Verifying claims");
    expect(stageLabel("awaiting_approval")).toBe("Human approval");
    expect(stageLabel("crawling")).toBe("Crawling");
  });
});

describe("cron", () => {
  it("describes common schedules and passes the rest through", () => {
    expect(describeCron("0 6 * * 1")).toBe("Mondays at 06:00 UTC");
    expect(describeCron("30 9 * * *")).toBe("Daily at 09:30 UTC");
    expect(describeCron("*/10 * * * *")).toBe("Every 10 minutes");
    expect(describeCron("0 6 1 * *")).toBe("0 6 1 * *");
    expect(describeCron("bad")).toBe("bad");
    expect(describeCron(null)).toBe("—");
  });
});

describe("alert kinds", () => {
  it("labels known kinds and falls back to sentence case", () => {
    expect(alertKindLabel("cannibalization_cluster")).toBe("Cannibalization clusters");
    expect(alertKindLabel("disk_full")).toBe("Disk full");
  });
});

describe("health sentence", () => {
  const now = new Date("2026-12-04T16:00:00.000Z");
  const worker = { enabled: true, started: true, workersRunning: true };
  const crawl = { lastCrawlAt: "2026-12-04T12:00:00.000Z", stale: false };

  it("reads as one line of facts when the machine is healthy", () => {
    expect(healthSentence({ worker, dbOk: true, crawl, alerts: [{ kind: "gsc_fixture_mode", severity: "info" }], now })).toBe(
      "Worker running, last crawl 4 hours ago, no failed runs.",
    );
  });

  it("counts site findings separately: they wait on a person, not on the machine", () => {
    const alerts = [
      { kind: "offer_copy_contradiction", severity: "warning" },
      { kind: "cannibalization_cluster", severity: "warning" },
      { kind: "cannibalization_cluster", severity: "warning" },
    ];
    expect(healthSentence({ worker, dbOk: true, crawl, alerts, now })).toBe(
      "Worker running, last crawl 4 hours ago, no failed runs. 3 site findings need a decision in Brand & rules.",
    );
  });

  it("names each machine problem with its count, worst first", () => {
    const s = healthSentence({
      worker: { enabled: true, started: true, workersRunning: false },
      dbOk: true,
      crawl: { lastCrawlAt: "2026-11-20T16:00:00.000Z", stale: true },
      alerts: [
        { kind: "runs_failed", severity: "critical", evidence: { total: 3, failures: [] } },
        { kind: "jobs_dead_lettered", severity: "warning", evidence: { queue: "refresh-advance", count: 1, lastError: null } },
      ],
      now,
    });
    expect(s).toBe("3 runs failed in the last 7 days, 1 job ran out of retries and the last crawl was 2 weeks ago.");
  });

  it("says when the worker is off or the site was never crawled", () => {
    expect(healthSentence({ worker: { enabled: false }, dbOk: true, crawl: { lastCrawlAt: null, stale: true }, alerts: [], now })).toBe(
      "The worker is off, so crawls and refreshes won't run and the site has never been crawled.",
    );
  });

  it("explains each alert's impact and where it gets fixed", () => {
    expect(alertImpact({ kind: "offer_copy_contradiction", severity: "warning", evidence: { affectedPages: 40 } })).toMatch(/^40 pages with offers to check/);
    expect(alertImpact({ kind: "cannibalization_cluster", severity: "warning" }, 10)).toMatch(/^10 groups of pages/);
    expect(alertImpact({ kind: "runs_failed", severity: "warning", evidence: { total: 1 } })).toBe("1 page wasn't refreshed because its run failed.");
    expect(alertImpact({ kind: "unknown", severity: "info" })).toBeNull();
    expect(alertImpact({ kind: "gsc_fixture_mode", severity: "info", evidence: { rowsBySource: { fixture_replay: 0 } } })).toContain("until search traffic is imported");
    expect(alertFixView("cannibalization_cluster")?.view).toBe("brand");
    expect(alertFixView("gsc_fixture_mode")?.view).toBe("aeo");
    expect(alertFixView("crawl_stale")).toBeNull();
  });
});

describe("runs and spend", () => {
  it("gives awaiting approval the signal mark and in-flight states ink", () => {
    expect(runStateTone("awaiting_approval")).toBe("signal");
    expect(runStateTone("published")).toBe("ok");
    expect(runStateTone("rejected")).toBe("bad");
    expect(runStateTone("drafting")).toBe("ink");
    expect(runStateTone("queued")).toBe("idle");
  });

  it("draws one pixel per step attempt and keeps failures in view when capped", () => {
    expect(stepCells({ attempts: 5, failed: 1, running: 1 }).cells.map((c) => c.tone)).toEqual(["ok", "ok", "ok", "idle", "bad"]);
    const capped = stepCells({ attempts: 300, failed: 4, running: 0 }, 100);
    expect(capped.cells).toHaveLength(100);
    expect(capped.cells.filter((c) => c.tone === "bad")).toHaveLength(4);
    expect(capped.hidden).toBe(200);
  });

  it("formats dollars with exactly 2 decimals", () => {
    expect(usd2(23.31974)).toBe("$23.32");
    expect(usd2(0.026696)).toBe("$0.03");
    expect(usd2(0.0012)).toBe("<$0.01");
    expect(usd2(0)).toBe("$0.00");
    expect(usd2(null)).toBe("—");
  });

  it("picks the one trigger that is your move", () => {
    expect(triggerMove({ crawlStale: true, awaiting: 5, executing: 0 })).toBe("crawl");
    expect(triggerMove({ crawlStale: false, awaiting: 0, executing: 0 })).toBe("refresh");
    expect(triggerMove({ crawlStale: false, awaiting: 5, executing: 0 })).toBeNull();
    expect(triggerMove({ crawlStale: false, awaiting: 0, executing: 1 })).toBeNull();
  });
});

describe("clip", () => {
  it("cuts prose at a sentence or clause boundary, never mid-word", () => {
    expect(clip("Short.", 40)).toBe("Short.");
    expect(clip("40 of 97 pages contradict /pricing (some offers): free tier on 34; free period on 38.", 60)).toBe(
      "40 of 97 pages contradict /pricing (some offers).",
    );
    expect(clip("one two three four five six seven", 15)).toBe("one two three…");
  });
});
