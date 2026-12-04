import type { InvariantReport } from "@maintouch/shared";
import { describe, expect, it, vi } from "vitest";
import {
  coalesce,
  filterCount,
  filterStates,
  gateBadge,
  invariantChecklist,
  liveInvariantFailures,
  parseFilter,
  publicationRefs,
  sectionLabel,
  shortUrl,
  splitSignals,
  warningLabel,
} from "./logic";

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
