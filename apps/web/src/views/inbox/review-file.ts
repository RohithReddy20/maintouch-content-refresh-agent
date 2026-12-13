import type { ClaimView, HunkView, RunDetail } from "$lib/api";
import { CLAIM_STATUS_LABELS, liveInvariantFailures } from "./logic";

type Review = Pick<RunDetail, "page" | "run" | "hunks" | "approval">;
const hidden = "[link omitted]";

/** Keep public web paths. Never include a URL's login, query, fragment, or a local destination. */
function publicLink(raw: string): string {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.$/, "");
    if (!/^https?:$/.test(url.protocol) || !host.includes(".") || /(?:^|\.)(?:local|localhost|internal|lan|home|test)$/.test(host)
        || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return hidden;
    return url.origin + url.pathname;
  } catch {
    return hidden;
  }
}

/** Plain text only. These common redactions complement manual inspection of the preview. */
function excerpt(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"')\]]+/gi, publicLink)
    .replace(/(?<![\w./])(?:\/(?:Users|home|private|var|tmp|etc|opt|Volumes)\/|[A-Za-z]:[\\/]|~\/)[^\s<>"')\]]+/g, "[path omitted]")
    .replace(/\b(?:bearer\s+|(?:[\w-]*(?:token|password|api[_-]?key|secret))\s*[=:]\s*)[^\s,)]+/gi, "[credential omitted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{10,}/g, "[credential omitted]");
}

function saved(at?: string | null) {
  return at && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : "Date unavailable";
}

function evidence(claim: ClaimView, index: number): string {
  const lines = [`${index + 1}. ${CLAIM_STATUS_LABELS[claim.status]} · ${excerpt(claim.claim)}`];
  if (claim.sourceUrl) {
    lines.push(publicLink(claim.sourceUrl), `Source last saved · ${saved(claim.sourceCrawledAt)}`);
  } else lines.push("No source linked");
  if (claim.sourceFailure) {
    lines.push(`Latest source scan failed${claim.sourceFailure.status ? " (HTTP " + claim.sourceFailure.status + ")" : ""} · ${saved(claim.sourceFailure.at)}`);
  }
  if (claim.evidenceSnippet) {
    lines.push(`${claim.evidenceVerbatim ? "Saved quote" : "Unconfirmed quote"} · “${excerpt(claim.evidenceSnippet)}”`);
    if (claim.status !== "verified" && claim.evidenceVerbatim) lines.push("Check whether the quote supports this exact claim.");
  } else lines.push("No supporting quote available.");
  return lines.join("\n");
}

function reviewStatus(detail: Review, edit: HunkView) {
  if (edit.reviewStatus === "rejected") return "Rejected";
  if (detail.run.state === "rejected") return "Review closed without delivery";
  if (edit.reviewStatus === "approved" && detail.run.state === "awaiting_approval" && edit.exception?.required) {
    return edit.exception.receipt ? "Previous sign-off is out of date" : "Approval recorded without the required sign-off";
  }
  if (edit.reviewStatus === "approved") return edit.editedText !== null ? "Signed off by reviewer" : "Approved by reviewer";
  if (detail.run.state === "published" || detail.run.state === "publishing") return "Left out of delivery";
  return edit.reviewStatus === "edited" ? "Saved without sign-off" : "Awaiting review";
}

function checks(detail: Review, edit: HunkView) {
  const { page, run } = detail;
  const flags: string[] = [];
  const gate = edit.approvalEligibility;
  const failures = liveInvariantFailures(gate.reasons);
  if (page.latestFetchFailure) flags.push("Page scan failed. Review and delivery paused.");
  if (page.snapshotChangedSinceRun || !run.baseContentHash) flags.push("Outdated or missing page snapshot.");
  if (page.locked) flags.push("The page is locked.");
  if (gate.retiredFact) flags.push("This edit cites a retired fact.");
  if (detail.approval.error) flags.push("Current approval checks unavailable.");
  if (failures.includes("locked_content_untouched")) flags.push("This edit touches protected content.");
  if (failures.some(id => id !== "locked_content_untouched")) flags.push("One or more editing rules failed.");
  if (run.state === "awaiting_approval" && edit.reviewStatus !== "rejected") {
    const receipt = edit.exception?.receipt;
    if (edit.exception?.required) flags.push("Individual sign-off required before delivery.");
    else if (receipt?.current) flags.push(`Individual sign-off recorded · ${saved(receipt.at)}. Evidence concerns remain.`);
    else if (!flags.length && gate.eligible) flags.push("Automatic checks passed for this edit.");
    else if (!flags.length && edit.reviewStatus !== "approved") flags.push("Individual review required.");
  }
  return flags;
}

/** Allowlist the fields in one edit. Do not serialize the API response or a model's private notes. */
export function reviewFile(detail: Review, editId: string, question: string, preparedAt: string): string {
  const edit = detail.hunks.find(h => h.id === editId);
  if (!edit) throw new Error("This edit is no longer available. Reopen the review.");
  const lines = [
    "CONTENT REVIEW", excerpt(detail.page.title), publicLink(detail.page.url),
    `Section · ${excerpt(edit.sectionHeading || "Introduction")}`,
    `Page last saved · ${saved(detail.page.lastCrawledAt)}`,
    `Prepared · ${saved(preparedAt)}`,
    "", "DECISION", reviewStatus(detail, edit), ...checks(detail, edit),
    "", "ORIGINAL", excerpt(edit.originalText) || "(New passage)",
    "", edit.editedText !== null ? "REVIEWER WORDING" : "PROPOSED WORDING", excerpt(edit.effectiveText) || "(Remove passage)",
    "", "EVIDENCE",
  ];
  if (edit.editedText !== null || edit.reviewStatus === "edited") {
    lines.push("The original checks do not verify the reviewer’s wording. Check it independently.");
  } else if (edit.approvalEligibility.retiredFact) {
    lines.push("Retired evidence is excluded. Ask the source owner for current support.");
  } else if (!edit.claims.length) {
    lines.push("No individual claims were checked for this wording.");
  } else {
    lines.push(edit.claims.map(evidence).join("\n\n"));
  }
  if (question.trim()) lines.push("", "QUESTION FOR THE REVIEWER", excerpt(question.trim()));
  lines.push("", "This file records a saved review. It does not confirm that a change is live.");
  return lines.join("\n") + "\n";
}
