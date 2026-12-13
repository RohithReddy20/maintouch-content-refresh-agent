import { describe, expect, it } from "vitest";
import type { HunkView, RunDetail } from "$lib/api";
import { reviewFile } from "./review-file";

const date = "2026-12-04T11:50:07.427Z";
function fixture() {
  const edit = {
    id: "target", sectionHeading: "Opening times", reviewStatus: "pending", editedText: null,
    originalText: "Our stores open at noon.", effectiveText: "All our stores open at noon.",
    approvalEligibility: { eligible: false, reasons: ["judge verdict reject: PRIVATE"], warnings: [] },
    rejectionNote: "PRIVATE", rationale: "PRIVATE",
    claims: [{
      claim: "All our stores open at noon.", status: "needs_review", reasoning: "PRIVATE",
      evidenceVerbatim: true, evidenceSnippet: "Some stores open at noon.",
      sourceUrl: "https://example.org/visit?key=PRIVATE#hide", sourceCrawledAt: date,
    }],
  } as unknown as HunkView;
  const detail = {
    run: { state: "awaiting_approval", baseContentHash: "base", workspaceId: "PRIVATE" },
    page: { title: "Store hours", url: "https://user:PRIVATE@example.org/locations?token=PRIVATE", lastCrawledAt: date },
    hunks: [edit, { id: "unrelated", effectiveText: "PRIVATE" }],
    approval: { error: null }, publications: [{ payload: { url: "https://example.org/PRIVATE" } }],
  } as unknown as RunDetail;
  return { detail, edit, render: (question = "") => reviewFile(detail, "target", question, date) };
}

describe("one-edit evidence export", () => {
  it("keeps the selected passage and source context separate from credentials and internal notes", () => {
    const { render } = fixture();
    const text = render("Which locations?");
    expect(text).toContain("Which locations?");
    expect(text).toContain("https://example.org/locations");
    expect(text).toContain("Needs review · All our stores open at noon.");
    expect(text).toContain("Some stores open at noon.");
    expect(text).toContain("Source last saved · " + date);
    expect(text).toContain("https://example.org/visit\n");
    expect(text).not.toMatch(/PRIVATE|#hide/);
  });

  it("omits stale support even if a fixture carries an old claim alongside edited wording", () => {
    const { render, edit } = fixture();
    edit.editedText = edit.effectiveText = "Visit our store.";
    edit.reviewStatus = "edited";
    expect(render()).toContain("Saved without sign-off");
    expect(render()).toContain("Visit our store.");
    expect(render()).not.toContain("Some stores open");
    edit.reviewStatus = "approved";
    expect(render()).toContain("Signed off by reviewer");
    expect(render()).toContain("Check it independently");
    edit.approvalEligibility.eligible = true;
    expect(render()).toContain("Automatic checks passed for this edit.");
  });

  it("labels locks, missing evidence, stale pages, retirement and omitted edits", () => {
    const { render, detail, edit } = fixture();
    edit.approvalEligibility.reasons = ["invariants failed: locked_content_untouched"];
    edit.claims[0]!.sourceCrawledAt = null;
    expect(render()).toContain("Source last saved · Date unavailable");
    expect(render()).toContain("touches protected content");
    detail.page.snapshotChangedSinceRun = true;
    edit.approvalEligibility.retiredFact = true;
    expect(render()).toContain("Outdated or missing");
    expect(render()).toContain("retired fact");
    expect(render()).not.toContain("Some stores open");
    detail.run.state = "published";
    expect(render()).toContain("Left out of delivery");
  });

  it("redacts common local paths, credentials, URL parameters, fragments and hidden controls in free text", () => {
    const { render, edit } = fixture();
    edit.claims[0]!.sourceUrl = "http://127.0.0.1:8000/PRIVATE";
    edit.originalText = "See [article](https://example.org/site?a=PRIVATE) and http://localhost:3001/PRIVATE.";
    const text = render("file:///Users/PRIVATE /tmp/PRIVATE C:\\Users\\PRIVATE Bearer PRIVATE key https://user:PRIVATE@example.org/#PRIVATE \u202e");
    expect(text).not.toMatch(/PRIVATE|localhost|127\.0\.0\.1|\u202e/);
    expect(text).toContain("[article](https://example.org/site)");
  });

  it("distinguishes an acknowledged warning from an expired sign-off without exporting private reasons", () => {
    const { render, edit } = fixture();
    edit.reviewStatus = "approved";
    const receipt = { at: date, reason: "PRIVATE", current: true };
    edit.exception = { fingerprint: "PRIVATE", concerns: [], required: false, receipt };
    expect(render()).toContain("Individual sign-off recorded · " + date);
    expect(render()).toContain("Evidence concerns remain");
    expect(render()).not.toMatch(/PRIVATE|Individual review required/);
    receipt.current = false;
    edit.exception.required = true;
    expect(render()).toContain("Previous sign-off is out of date");
    expect(render()).toContain("Individual sign-off required before delivery");
    expect(render()).not.toMatch(/Approved by reviewer|PRIVATE/);
    edit.exception.receipt = null;
    expect(render()).toContain("Approval recorded without the required sign-off");
  });

  it("refuses an unknown edit instead of exporting a substitute", () => {
    const { detail } = fixture();
    expect(() => reviewFile(detail, "missing", "", date)).toThrow("no longer available");
  });
});
