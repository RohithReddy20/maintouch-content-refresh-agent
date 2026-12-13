import type { ClaimVerification } from "@maintouch/shared";

export function citesRetiredFact(signals: string[], retired: ReadonlySet<string>): boolean {
  if (!retired.size) return false;
  for (const match of signals.join(" ").matchAll(/\bfact:\s*([a-f0-9-]{36})\b/gi)) {
    if (retired.has(match[1]!.toLowerCase())) return true;
  }
  return false;
}

/** Never offer the judge a retired quotation as proof. Keep the stored verification intact for history. */
export function checkRetiredClaim(c: ClaimVerification, retired: ReadonlySet<string>): ClaimVerification {
  if (!c.factId || !retired.has(c.factId)) return c;
  return {
    ...c,
    status: c.status === "verified" ? "needs_review" : c.status,
    downgradedFrom: c.status === "verified" ? "verified" : c.downgradedFrom,
    reasoning: "The cited fact was retired. Check the evidence with the website owner.",
    evidenceVerbatim: false, evidenceSnippet: null,
  };
}
