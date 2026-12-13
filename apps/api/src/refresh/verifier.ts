/**
 * Claim Verifier (spec §2.4): deterministic token scan → LLM claim extraction/judgement → deterministic gate
 * (finalizeClaims) that downgrades any "verified" claim whose fact id / verbatim snippet doesn't check out and
 * adds claims for numeric/date tokens the LLM missed.
 */
import {
  ClaimVerifierOutputSchema,
  extractNewClaimTokens,
  finalizeClaims,
  normalizeUrl,
  type ClaimToken,
  type ClaimVerification,
  type RefreshHunk,
} from "@maintouch/shared";
import type { LlmProvider } from "../llm/types.js";
import type { RefreshContext } from "./context.js";
import { callInfo, type LlmCallInfo, type StepMeta } from "./drafter.js";
import { buildVerifierPrompt } from "./prompts.js";

export interface VerifyClaimsResult {
  claims: ClaimVerification[];
  llm: LlmCallInfo;
  tokens: ClaimToken[];
  /** Number of claims the LLM returned before the deterministic gate. */
  llmClaimCount: number;
  /** Cited URLs that are not crawled pages (cannot serve as evidence). */
  uncrawledCitedUrls: string[];
}

/** Resolve a cited URL to crawled markdown (exact key, then normalized form), or null when not crawled. */
export function lookupCrawledText(ctx: Pick<RefreshContext, "pageTextByUrl" | "siteOrigin">, url: string): string | null {
  const direct = ctx.pageTextByUrl[url];
  if (direct !== undefined) return direct;
  const normalized = normalizeUrl(url, ctx.siteOrigin);
  return normalized ? (ctx.pageTextByUrl[normalized] ?? null) : null;
}

export async function verifyClaims(
  llm: LlmProvider,
  ctx: RefreshContext,
  hunks: RefreshHunk[],
  meta: StepMeta,
): Promise<VerifyClaimsResult> {
  const profile = ctx.profile.profile;
  const tokens = extractNewClaimTokens(hunks, [profile.brandName]);

  const citedUrls = [...new Set(hunks.flatMap((h) => h.citedUrls))].sort();
  const citedPages = citedUrls.map((url) => ({ url, markdown: lookupCrawledText(ctx, url) }));

  const parts = buildVerifierPrompt(profile, ctx.facts, {
    pageUrl: ctx.page.url,
    pageMarkdown: ctx.page.markdown,
    hunks,
    tokens,
    citedPages,
  });
  const res = await llm.generateStructured({
    ...parts,
    tier: "standard",
    schema: ClaimVerifierOutputSchema,
    schemaName: "ClaimVerifierOutput",
    maxTokens: 8000,
    meta: { ...meta, purpose: "verify_claims" },
  });

  // Make cited pages resolvable under the URL string the model/hunk used, so the verbatim check can find them.
  const pageTextByUrl: Record<string, string> = { ...ctx.pageTextByUrl };
  for (const p of citedPages) if (p.markdown !== null) pageTextByUrl[p.url] = p.markdown;

  // The prompt shows facts as "[fact:<id>]"; accept the id with or without that prefix (formatting, not evidence).
  const judgements = res.data.claims.map((c) => ({ ...c, factId: c.factId?.replace(/^\s*fact:\s*/i, "").trim() || null }));
  const claims = finalizeClaims(judgements, hunks, { facts: ctx.facts, retiredFactIds: ctx.profile.retiredFactIds, pageTextByUrl, selfUrl: ctx.page.url }, tokens);
  return {
    claims,
    llm: callInfo(res),
    tokens,
    llmClaimCount: res.data.claims.length,
    uncrawledCitedUrls: citedPages.filter((p) => p.markdown === null).map((p) => p.url),
  };
}
