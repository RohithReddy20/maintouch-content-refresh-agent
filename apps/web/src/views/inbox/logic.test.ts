import type { InvariantReport } from "@maintouch/shared";
import { describe, expect, it, vi } from "vitest";
import {
  age,
  andList,
  coalesce,
  decisionLoad,
  publicationLabel,
  displayTitle,
  EMPTY_ORDER,
  evalReasonText,
  filterCount,
  filterStates,
  gateBadge,
  invariantChecklist,
  liveInvariantFailures,
  nextUndecided,
  parseFilter,
  queueOffset,
  priorityLabel,
  publicationRefs,
  queueGroup,
  reasonText,
  reconcileQueue,
  runGate,
  sectionLabel,
  shortUrl,
  splitSignals,
  warningLabel,
  whyLine,
} from "./logic";

it("keeps inbox pages bounded and isolates failed runs from no-edit results", () => {
  expect(queueOffset("100")).toBe(100);
  for (const value of [undefined, "-50", "53", "NaN", "Infinity", "50000000000000000000"]) {
    expect(queueOffset(value)).toBe(0);
  }
  expect(filterStates("no_changes")).toEqual(["no_changes"]);
  expect(filterStates("failed")).toEqual(["failed"]);
});

const report = (failing: { id: InvariantReport["checks"][number]["id"]; hunks: number[]; details: string }[]): InvariantReport => ({
  passed: failing.length === 0,
  diffRatio: 0.07,
  hunkPassed: [],
  checks: (
    ["internal_links_preserved", "url_canonical_unchanged", "locked_content_untouched", "diff_budget", "banned_claims", "structure_and_anchor_match"] as const
  ).map((id) => {
    const f = failing.find((x) => x.id === id);
    return { id, passed: !f, details: f?.details ?? "ok", offendingHunks: f?.hunks ?? [] };
  }),
});

describe("liveInvariantFailures", () => {
  it("reads the invariant ids from the gate's reason", () => {
    expect(liveInvariantFailures(["invariants failed: locked_content_untouched, diff_budget", "no judge verdict for this hunk"])).toEqual([
      "locked_content_untouched",
      "diff_budget",
    ]);
    expect(liveInvariantFailures(['1 ungrounded claim(s): "x"'])).toEqual([]);
  });
});

describe("invariantChecklist", () => {
  it("lists all six invariants, passing when nothing blames the hunk", () => {
    const rows = invariantChecklist({ hunkIndex: 0, invariantViolations: [], approvalEligibility: { eligible: true, reasons: [], warnings: [] } }, report([]));
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.passed && r.detail === "")).toBe(true);
  });

  it("fails a check the drafting report blames on this hunk, with the report's detail", () => {
    const rows = invariantChecklist(
      {
        hunkIndex: 2,
        invariantViolations: ["locked_content_untouched"],
        approvalEligibility: { eligible: false, reasons: ["invariants failed: locked_content_untouched"], warnings: [] },
      },
      report([{ id: "locked_content_untouched", hunks: [2], details: "hunk 2 edits a pricing line" }]),
    );
    const row = rows.find((r) => r.id === "locked_content_untouched")!;
    expect(row).toMatchObject({ passed: false, detail: "hunk 2 edits a pricing line", liveOnly: false });
    expect(rows.filter((r) => !r.passed)).toHaveLength(1);
  });

  it("does not blame a hunk for a check another hunk failed", () => {
    const rows = invariantChecklist(
      { hunkIndex: 0, invariantViolations: [], approvalEligibility: { eligible: true, reasons: [], warnings: [] } },
      report([{ id: "diff_budget", hunks: [3], details: "hunk 3 too large" }]),
    );
    expect(rows.every((r) => r.passed)).toBe(true);
  });

  it("marks a check that only the live re-check fails", () => {
    const rows = invariantChecklist(
      { hunkIndex: 0, invariantViolations: [], approvalEligibility: { eligible: false, reasons: ["invariants failed: locked_content_untouched"], warnings: [] } },
      report([]),
    );
    const row = rows.find((r) => r.id === "locked_content_untouched")!;
    expect(row.passed).toBe(false);
    expect(row.liveOnly).toBe(true);
    expect(row.detail).toMatch(/live re-check/);
  });
});

describe("queue helpers", () => {
  it("maps filters to states and counts", () => {
    expect(filterStates("published")).toEqual(["publishing", "published"]);
    expect(filterStates("all")).toBeUndefined();
    expect(parseFilter("rejected")).toBe("rejected");
    expect(parseFilter("bogus")).toBe("awaiting_approval");
    expect(parseFilter(undefined)).toBe("awaiting_approval");
    const byState = { awaiting_approval: 5, rejected: 5, publishing: 1, published: 2 };
    expect(filterCount("published", byState, 13)).toBe(3);
    expect(filterCount("all", byState, 13)).toBe(13);
    expect(filterCount("rejected", undefined, 13)).toBeNull();
  });

  it("builds the clean/blocked badge only for runs at the gate", () => {
    const hunks = { total: 4, pending: 4, approved: 0, rejected: 0, edited: 0, invariantFailures: 1, judgeRejects: 1 };
    expect(gateBadge({ hunks: { ...hunks, approvalEligible: 1 } })).toEqual({ clean: 1, blocked: 3 });
    expect(gateBadge({ hunks: { ...hunks, approvalEligible: null } })).toBeNull();
  });

  it("phrases gate warnings", () => {
    expect(warningLabel("judge_revise")).toBe("The judge asked for a revision");
    expect(warningLabel("needs_review_claims:1")).toBe("1 claim needs review");
    expect(warningLabel("needs_review_claims:3")).toBe("3 claims need review");
    expect(warningLabel("other")).toBe("other");
  });
});

describe("display helpers", () => {
  it("counts fact references and keeps other signals", () => {
    expect(splitSignals(["gsc:ctr -43.0%", "fact:abc", "aeo:'x' 0/3", "fact:def"])).toEqual({ other: ["gsc:ctr -43.0%", "aeo:'x' 0/3"], facts: 2 });
  });

  it("shortens URLs to host and path", () => {
    expect(shortUrl("https://maintouch.com/")).toBe("maintouch.com");
    expect(shortUrl("https://maintouch.com/pricing/?a=1")).toBe("maintouch.com/pricing");
    expect(shortUrl("not a url")).toBe("not a url");
  });

  it("labels the intro section", () => {
    expect(sectionLabel({ sectionHeading: "", anchor: "__intro" })).toBe("Page introduction");
    expect(sectionLabel({ sectionHeading: "Pricing", anchor: "pricing" })).toBe("Pricing");
  });
});

describe("publicationRefs", () => {
  it("reads git mirror, PR and webhook references from the payload", () => {
    expect(
      publicationRefs({ payload: { mode: "local", details: { branch: "refresh/x", commitSha: "abc", mergeSha: "def" }, rollback: { revertSha: "999" } } }),
    ).toMatchObject({ mode: "local", branch: "refresh/x", commitSha: "abc", mergeSha: "def", revertSha: "999", deliveryId: null });
    expect(publicationRefs({ payload: { details: { prNumber: 12, prUrl: "https://github.com/o/r/pull/12" } } })).toMatchObject({ prNumber: 12 });
    expect(publicationRefs({ payload: { details: { deliveryId: "d1" }, rollback: { deliveryId: "d2" } } })).toMatchObject({
      deliveryId: "d1",
      rollbackDeliveryId: "d2",
    });
    expect(publicationRefs({ payload: null })).toMatchObject({ mode: null, commitSha: null });
  });
});

describe("coalesce", () => {
  it("runs once after a burst", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const c = coalesce(fn, 100);
    c();
    c();
    c();
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    c();
    c.cancel();
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

const counts = (o: Partial<{ total: number; pending: number; approved: number; rejected: number; edited: number; approvalEligible: number | null }> = {}) => ({
  total: 4,
  pending: 4,
  approved: 0,
  rejected: 0,
  edited: 0,
  invariantFailures: 0,
  judgeRejects: 0,
  approvalEligible: 4,
  ...o,
});
const item = (id: string, o: { score?: number | null; created?: string; hunks?: ReturnType<typeof counts>; needs?: number; ungrounded?: number; evalPassed?: boolean } = {}) => ({
  id,
  state: "awaiting_approval" as const,
  priorityScore: o.score === undefined ? 0.3 : o.score,
  createdAt: o.created ?? "2026-12-04T10:00:00.000Z",
  hunks: o.hunks ?? counts(),
  claims: { verified: 5, needs_review: o.needs ?? 0, ungrounded: o.ungrounded ?? 0 },
  eval: o.evalPassed === undefined ? null : { id: "e", overallScore: 4, passed: o.evalPassed, gateReasons: [] },
});

describe("queue grouping and ranking", () => {
  it("groups awaiting runs into ready, needs a look and blocked", () => {
    expect(queueGroup(item("a", { evalPassed: true }))).toBe("ready");
    expect(queueGroup(item("b", { needs: 1, evalPassed: true }))).toBe("look");
    expect(queueGroup(item("c", { evalPassed: false }))).toBe("look");
    expect(queueGroup(item("d", { hunks: counts({ approvalEligible: 1 }) }))).toBe("blocked");
    // A rejected edit is decided: it no longer blocks.
    expect(queueGroup(item("e", { hunks: counts({ rejected: 1, pending: 3, approvalEligible: 3 }) }))).toBe("ready");
  });

  it("ranks by priority on first load and holds SSE arrivals back", () => {
    const a = item("a", { score: 0.2 });
    const b = item("b", { score: 0.4 });
    const c = item("c", { score: null });
    const first = reconcileQueue(EMPTY_ORDER, [a, b, c], "reset", "awaiting_approval");
    expect(first.order).toEqual(["b", "a", "c"]);
    expect(first.held).toEqual([]);

    // A new, higher-priority run arrives over SSE and a run's group changes: nothing moves.
    const d = item("d", { score: 0.9 });
    const aBlocked = { ...a, hunks: counts({ approvalEligible: 2 }) };
    const live = reconcileQueue(first, [d, b, aBlocked, c], "live", "awaiting_approval");
    expect(live.order).toEqual(["b", "a", "c"]);
    expect(live.held).toEqual(["d"]);
    expect(live.groups.a).toBe(first.groups.a);

    // The user's own decision regroups in place; a run that left drops out at once.
    const own = reconcileQueue(live, [d, aBlocked, c], "own", "awaiting_approval");
    expect(own.order).toEqual(["a", "c"]);
    expect(own.groups.a).toBe("blocked");
    expect(own.held).toEqual(["d"]);

    expect(reconcileQueue(own, [d, aBlocked, c], "reset", "awaiting_approval").order).toEqual(["d", "a", "c"]);
  });

  it("keeps newest-first order outside the awaiting filter", () => {
    const r = reconcileQueue(EMPTY_ORDER, [item("x", { score: 0.1 }), item("y", { score: 0.9 })], "reset", "rejected");
    expect(r.order).toEqual(["x", "y"]);
    expect(r.groups).toEqual({});
  });

  it("phrases decision load, priority and age with their units", () => {
    expect(decisionLoad({ state: "awaiting_approval", hunks: counts({ approvalEligible: 1 }), reviewNote: null, error: null })).toBe("4 edits, 3 need review");
    expect(decisionLoad({ state: "awaiting_approval", hunks: counts(), reviewNote: null, error: null })).toBe("4 edits, all can ship");
    expect(decisionLoad({ state: "awaiting_approval", hunks: counts({ approved: 2, pending: 2, approvalEligible: 3 }), reviewNote: null, error: null })).toBe(
      "2 of 4 edits decided, 1 needs review",
    );
    expect(decisionLoad({ state: "no_changes", hunks: counts({ total: 0 }), reviewNote: null, error: null })).toBe("No edit proposed");
    expect(decisionLoad({ state: "published", hunks: counts({ approved: 3, approvalEligible: null }), reviewNote: null, error: null })).toBe("Delivery recorded");
    expect(priorityLabel(0.3135)).toBe("Priority 0.31 of 1");
    expect(priorityLabel(null)).toBe("No priority score");
    const now = new Date("2026-12-04T12:00:00.000Z");
    expect(age("2026-12-04T11:59:40.000Z", now)).toBe("now");
    expect(age("2026-12-04T11:48:00.000Z", now)).toBe("12m");
    expect(age("2026-12-04T07:00:00.000Z", now)).toBe("5h");
    expect(age("2026-12-01T12:00:00.000Z", now)).toBe("3d");
  });
});

describe("words for reasons", () => {
  it("phrases gate and eval reasons", () => {
    expect(reasonText("invariants failed: locked_content_untouched, diff_budget")).toBe("Changes locked content and goes over the diff budget");
    expect(reasonText('3 ungrounded claim(s): "a"; "b"; "c"')).toBe("3 ungrounded claims");
    expect(reasonText('judge verdict "reject" (locked_cta_touched): Modifies locked pricing')).toBe("The judge rejected it: touches a locked CTA or pricing line");
    expect(reasonText("1 claim(s) need review")).toBe("1 claim needs review");
    expect(reasonText('judge verdict "revise": Shorten this answer')).toBe("Revision requested");
    expect(reasonText("no judge verdict for this hunk")).toBe("No judge verdict");
    expect(evalReasonText("overall judge score 3.17 < 3.5")).toBe("judge score 3.17 of 5, needs 3.5");
    expect(evalReasonText("surgical_scope scored 2 < 3")).toBe("surgical scope 2 of 5, needs 3");
    expect(andList(["a", "b", "c"])).toBe("a, b and c");
  });

  it("strips the site suffix from a page title", () => {
    expect(displayTitle("Profound AEO: Capabilities & Limits Dec 2026 | Maintouch")).toBe("Profound AEO: Capabilities & Limits Dec 2026");
    expect(displayTitle("No suffix here")).toBe("No suffix here");
  });

  it("says why a page was picked from its two strongest signals", () => {
    const b = {
      total: 0.31,
      gscDecay: 0.06,
      strikingDistance: 0.94,
      aeoGap: 0.34,
      staleness: 0.01,
      excluded: false,
      exclusionReasons: [],
      strikingQueries: [
        { query: "q1", position: 14.8, impressions: 9507 },
        { query: "q2", position: 10.7, impressions: 3826 },
      ],
      matchedAeoPrompts: [
        { promptId: "p1", text: "x", relevance: 0.34, mentionRate: 0 },
        { promptId: "p2", text: "y", relevance: 0.31, mentionRate: 0 },
      ],
    };
    expect(whyLine(b, "Maintouch")).toBe("2 queries sit in striking distance (positions 10.7 to 14.8) and Maintouch is missing from AI answers for 2 prompts");
    expect(whyLine({ ...b, strikingQueries: [], matchedAeoPrompts: [], gscDecay: 0.5 })).toBe("Search performance is declining");
    expect(whyLine(null)).toBeNull();
  });
});

describe("runGate", () => {
  const hunk = (id: string, o: { status?: "pending" | "approved" | "rejected" | "edited"; reasons?: string[]; warnings?: string[]; v?: number; nr?: number; ug?: number } = {}) => ({
    id,
    reviewStatus: o.status ?? "pending",
    approvalEligibility: { eligible: !(o.reasons ?? []).length, reasons: o.reasons ?? [], warnings: o.warnings ?? [] },
    claimSummary: { verified: o.v ?? 2, needs_review: o.nr ?? 0, ungrounded: o.ug ?? 0 },
    judgeVerdict: (o.reasons ?? []).some((r) => r.startsWith("judge")) ? { verdict: "reject" as const, reasonCode: "locked_cta_touched" as const, note: "" } : null,
    section: { diff: "", sectionAnchor: "x", applyError: null },
  });

  it("lists blockers first with their edits and folds what passed", () => {
    const g = runGate({
      hunks: [
        hunk("1", { reasons: ["invariants failed: locked_content_untouched"] }),
        hunk("2", { reasons: ["invariants failed: locked_content_untouched", 'judge verdict "reject" (locked_cta_touched): x'], nr: 1 }),
        hunk("3", { warnings: ["judge_revise"] }),
        hunk("4", { status: "rejected", reasons: ["hunk is rejected (not in the set that would ship)"], ug: 3 }),
      ],
      page: { snapshotChangedSinceRun: false, locked: false },
      approvalError: null,
      evaluation: { passed: false, overallScore: 3.17, gateReasons: ["overall judge score 3.17 < 3.5"] },
    });
    expect(g.open).toBe(3);
    expect(g.canShip).toBe(1);
    expect(g.rows.map((r) => [r.key, r.tone])).toEqual([
      ["inv-locked_content_untouched", "bad"],
      ["judge-reject", "bad"],
      ["claims", "review"],
      ["judge-revise", "review"],
      ["eval", "review"],
    ]);
    expect(g.rows[0]!.parts[0]).toEqual({ text: "Changes locked content in", edits: [1, 2] });
    expect(g.rows[1]!.parts.map((p) => p.text)).toEqual(["The judge rejected", "touches a locked CTA or pricing line"]);
    // Claims of the rejected edit no longer count.
    expect(g.claims).toEqual({ verified: 6, needs_review: 1, ungrounded: 0 });
    expect(g.passed).toHaveLength(5);
  });

  it("passes cleanly when nothing blocks", () => {
    const g = runGate({
      hunks: [hunk("1"), hunk("2")],
      page: { snapshotChangedSinceRun: false, locked: false },
      approvalError: null,
      evaluation: { passed: true, overallScore: 4.17, gateReasons: [] },
    });
    expect(g.rows.map((r) => [r.key, r.tone])).toEqual([["claims", "ok"]]);
    expect(g.passed).toContain("Eval passed, judge score 4.17 of 5");
    expect(g.passed).toHaveLength(8);
  });

  it("finds the next undecided edit, wrapping around", () => {
    expect(nextUndecided(["approved", "pending", "rejected", "pending"], 1)).toBe(3);
    expect(nextUndecided(["pending", "approved", "pending"], 2)).toBe(0);
    expect(nextUndecided(["approved", "rejected"], 0)).toBeNull();
  });
});

it("distinguishes local writes, pull requests and webhook receipts from deployment", () => {
  const pub = { status: "published" as const, adapterType: "github_pr" as const, payload: { mode: "local" } };
  expect(publicationLabel(pub)).toBe("Saved locally");
  expect(publicationLabel({ ...pub, status: "rolled_back" })).toBe("Rolled back locally");
  expect(publicationLabel({ ...pub, payload: { mode: "remote" } })).toBe("Pull request recorded");
  expect(publicationLabel({ ...pub, status: "rolled_back", payload: { rollback: { action: "revert_pr" } } })).toBe("Revert PR requested");
  expect(publicationLabel({ ...pub, adapterType: "webhook" })).toBe("Delivery accepted");
});
