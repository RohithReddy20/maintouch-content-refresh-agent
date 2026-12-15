import type { DraftInputs } from "@maintouch/shared";
import type { ClaimView } from "$lib/api";

// Advisory checks for explicit English wording. Absence of a warning proves nothing
// about a paraphrase. These helpers never alter the saved assessment or decision gate.
const absence = /\b(?:no|not|none|neither|without|lacks?|missing|unavailable|absent|unmeasured|insufficient|incomplete|whether|if|would|could|should|might|need(?:ed|s)?|recommend(?:ed|s)?)\b|n['’]t\b/i;
const checked = /\b(?:checked|reviewed|examined|used|compared|measured|observed|analy[sz]ed|verified|based on|according to)\b/i;
const result = /\b(?:shows?|showed|confirms?|confirmed|indicates?|indicated|suggests?|suggested)\b/i;
const searchData = /\b(?:search console|gsc|(?:measured|live) search|search (?:data|performance|metrics|traffic|impressions|clicks|rankings|analytics|evidence))\b/i;
const answerData = /\b(?:ai[- ]answer(?:s| samples?)?|answer[- ]engine (?:data|samples?|results|evidence|metrics)|aeo (?:probes?|results|data|evidence|samples?))\b/i;

export function explanationWarning(reason: string | null, inputs?: DraftInputs | null): string | null {
  if (!reason || !inputs) return null;
  const missingSearch = inputs.searchSource === null && inputs.comparison === "none" && inputs.strikingQueries === 0;
  const missingAnswers = inputs.prompts === 0 && inputs.answerSamples === 0;
  if (!missingSearch && !missingAnswers) return null;
  let search = false;
  let answers = false;
  // Avoid attributing quoted titles, hypotheticals and explicit statements of missing data to a measurement.
  const explanation = reason.replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, " ");
  for (const clause of explanation.split(/[.!?;\n]|\b(?:but|however|whereas)\b/i)) {
    if (absence.test(clause)) continue;
    const mentions = (source: RegExp) => {
      const match = source.exec(clause);
      if (!match) return false;
      return checked.test(clause.slice(0, match.index + match[0].length)) || result.test(clause.slice(match.index + match[0].length));
    };
    search ||= missingSearch && mentions(searchData);
    answers ||= missingAnswers && mentions(answerData);
  }
  if (search && answers) return "The explanation mentions search data and AI answers. Neither was supplied to this draft.";
  if (search) return "The explanation mentions search data. None was supplied to this draft.";
  if (answers) return "The explanation mentions AI answers. No answer samples were supplied to this draft.";
  return null;
}

const restriction = /^(.*?)(?:,?\s+(?:and|but)\s+)((?:cannot|can['’]t|must not|mustn['’]t|may not|can only)\s+[^.!?;]+)[.!]?$/i;
const possibleParaphrase = /\b(?:no|never|not|cannot|only|except|unless|prohibited|forbidden|ineligible|unavailable|non[-\w]+)\b|n['’]t\b/i;
const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[.!]$/, "").trim();

/** Only flag a close copy that ends right before a restriction in the same verified sentence. */
export function missingRestriction(
  claim: Pick<ClaimView, "status" | "evidenceSnippet" | "evidenceVerbatim" | "sourceFailure" | "sourceUrl">,
  sentence: string | undefined,
  proposed: string,
): string | null {
  if (!sentence || !claim.sourceUrl || claim.status !== "verified" || !claim.evidenceVerbatim ||
      claim.sourceFailure || !claim.evidenceSnippet || possibleParaphrase.test(proposed)) return null;
  const match = restriction.exec(claim.evidenceSnippet.trim());
  if (!match || !match[1] || !match[2] || normalize(match[1]).split(" ").length < 3) return null;
  return normalize(match[1]) === normalize(sentence) ? match[2].trim() : null;
}
