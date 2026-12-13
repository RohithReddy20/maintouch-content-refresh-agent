import type { ClaimVerification } from "./schemas.js";
import { maskMarkdownCode, normalizeForMatch, stripMarkdown } from "./text.js";

const plain = (text: string) => normalizeForMatch(stripMarkdown(maskMarkdownCode(text)));
const CURRENCY = /[$€£₹]\s*\d/;
const PRICE = /^([^.!?;:\n$€£₹]{2,72}?)\s+(?:starts?(?:\s+(?:at|from))?|costs?|is priced at|is available for|is)\s*([$€£₹]\s*[\d,.]*\d)/i;
const SKIP = new Set(("the a an and or of in with to at on per is are can for it uses includes offers you your we our service product " +
  "plan package tier subscription each from starting starts costs trial price free day days month months year years annually monthly " +
  "when pay paid billed billing need needed no call sales credit card available").split(" "));

// Only look for an association between two independently checked claims in the same sentence.
// A finding requests review. Matching words are never sufficient to verify a claim.
function terms(text: string): Set<string> {
  const tokens = text.match(/\p{L}+/gu) ?? [];
  return new Set(tokens.filter(t => t.length >= 3 && !SKIP.has(t))
    .map(t => t.length > 4 && !t.endsWith("ss") ? t.replace(/s$/, "") : t));
}

function containsName(text: string, name: string): boolean {
  // Pad both sides so "Plus" doesn't match "PlusOne".
  const spaced = (value: string) => " " + value.replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  return spaced(text).includes(spaced(name));
}

function priceInfo(record: ClaimVerification) {
  const match = stripMarkdown(record.claim).trim().match(PRICE);
  if (!match) return null;
  const name = match[1]!.replace(/^(?:the|our)\s+/i, "").replace(/\s+(?:plan|tier|package|subscription)$/i, "").trim();
  if (!name || !/\p{L}/u.test(name) || /^(it|this|that|pricing|plans?|packages?|subscription|service)$/i.test(name)) return null;
  return { name, normalized: plain(name), amount: match[2]!.replace(/\s/g, "") };
}

export function planEvidenceWarning(sentence: string, claims: ClaimVerification[]): string | undefined {
  if (!CURRENCY.test(sentence) || claims.length < 2) return;
  const text = plain(sentence);
  const verified = claims.filter(c => c.status === "verified" && c.evidenceVerbatim && c.evidenceSnippet);
  for (const price of verified) {
    const plan = priceInfo(price);
    if (!plan || !containsName(text, plan.normalized)) continue;
    const amounts = text.match(/[$€£₹]\s*[\d,.]*\d/g)?.map(x => x.replace(/\s/g, ""));
    if (!amounts?.includes(plan.amount)) continue;
    const nameTerms = terms(plan.normalized);
    const featureTerms = terms(text);
    for (const feature of verified) {
      if (feature === price || CURRENCY.test(feature.claim)) continue;
      const shared = [...terms(plain(feature.claim))].filter(t => !nameTerms.has(t) && featureTerms.has(t));
      if (shared.length < 2) continue;
      // Accept an explicit connection within a single source clause. Merely appearing on the
      // same pricing page (e.g. another column or the following sentence) isn't enough.
      const connected = [feature, price].some(record => record.evidenceSnippet!.split(/(?<=[.!?;])\s+|\n+|,?\s+(?:but|whereas|while|however)\s+/iu).some(clause => {
        const quote = plain(clause);
        if (!containsName(quote, plan.normalized)) return false;
        const words = terms(quote);
        return shared.filter(term => words.has(term)).length >= 2;
      }));
      if (!connected) {
        return `Check which features come with ${plan.name}. The price and the feature are quoted separately. Find a source that includes both in this plan.`;
      }
    }
  }
}
