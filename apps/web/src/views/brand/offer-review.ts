import type { OfferCopyFinding, OfferReviewRow } from "$lib/api";

export function decisionLabel(row: OfferReviewRow) {
  if (!row.latest) return "Unreviewed";
  if (!row.latest.current) return "Review again";
  return { valid: "Valid", expired: "Expired", unresolved: "Unresolved" }[row.latest.decision];
}

// Quotes and leading whitespace can be part of scraped copy. Export every cell as text.
export function csvCell(value: string) {
  const text = /^[\s\uFEFF]*[=+\-@]/u.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function offerCsv(finding: OfferCopyFinding) {
  const reference = (finding.pricingCrawls ?? []).map(p => p.url + " (" + p.crawledAt + ")").join(" | ");
  const facts = finding.pricing.evidence.map(e => e.url + " — " + e.text).join(" | ");
  const rows = [["Page", "Crawled UTC", "Offers", "Excerpts", "Pricing pages and crawl times", "Pricing evidence",
    "Review status", "Last decision", "Last note", "Reviewed UTC"]];
  for (const row of finding.reviews ?? []) {
    rows.push([row.url, row.crawledAt, row.excerpts.map(e => e.offer).join(" | "),
      [...new Set(row.excerpts.map(e => e.sentence))].join(" | "), reference, facts, decisionLabel(row),
      row.latest?.decision ?? "", row.latest?.note ?? "", row.latest?.at ?? ""]);
  }
  return "\uFEFF" + rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
