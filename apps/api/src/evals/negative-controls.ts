/**
 * Negative controls ("eval of the evaluator").
 *
 * The deterministic gates passed 100% of round-1 hunks on first attempt. That is only meaningful if the gates can
 * actually fail on real data. This module takes REAL drafted hunks + claim verifications for a real page and applies
 * known corruptions (dropped link, invented URL, paraphrased anchor text, banned claim, canonical injection, locked
 * section, full rewrite, H1 injection, fabricated evidence, fake fact id, uncovered statistic). Each control records
 * whether the gate that should catch it did. Nothing here calls an LLM, and the mutated hunks are never persisted.
 */
import {
  checkInvariants,
  extractMarkdownLinks,
  extractNewClaimTokens,
  finalizeClaims,
  isInternalUrl,
  normalizeUrl,
  type ClaimVerification,
  type InvariantId,
  type LlmClaimJudgement,
  type RefreshHunk,
} from "@maintouch/shared";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { claimVerifications, refreshHunks } from "../db/schema.js";
import { invariantContextFor, loadRefreshContext, type RefreshContext } from "../refresh/context.js";

export interface ControlResult {
  control: string;
  gate: InvariantId | "claim_gate";
  /** What the corruption was applied to (page path + hunk ordinal). */
  target: string;
  detected: boolean;
  evidence: string;
}

const INVENTED_SLUG = "/blogs/this-page-does-not-exist-2027-edition";

function invariantFails(ctx: RefreshContext, hunks: RefreshHunk[], gate: InvariantId, opts: { lockedAnchors?: string[]; locked?: boolean } = {}) {
  const base = invariantContextFor(ctx, hunks);
  const ic = {
    ...base,
    lockedAnchors: opts.lockedAnchors ?? base.lockedAnchors,
    page: { ...base.page, locked: opts.locked ?? base.page.locked },
  };
  const report = checkInvariants(ic);
  const check = report.checks.find((c) => c.id === gate);
  return { detected: check ? !check.passed : false, evidence: check?.details ?? "check missing" };
}

function replaceHunk(hunks: RefreshHunk[], i: number, patch: Partial<RefreshHunk>): RefreshHunk[] {
  return hunks.map((h, j) => (j === i ? { ...h, ...patch } : h));
}

/** Pick the first word of ≥5 letters and swap it — a 1-word "paraphrase" of the anchor text. */
function paraphrase(text: string): string | null {
  const m = /\b([A-Za-z]{5,})\b/.exec(text);
  if (!m || m.index === undefined) return null;
  return `${text.slice(0, m.index)}Notably${text.slice(m.index + m[1]!.length)}`;
}

export function invariantControls(ctx: RefreshContext, hunks: RefreshHunk[]): ControlResult[] {
  const out: ControlResult[] = [];
  const path = ctx.page.path;
  const push = (control: string, gate: InvariantId, i: number | "all", r: { detected: boolean; evidence: string }) =>
    out.push({ control, gate, target: `${path}#${i}`, detected: r.detected, evidence: r.evidence.slice(0, 300) });
  if (hunks.length === 0) return out;

  // Baseline: the unmodified real hunks (reported so false positives are visible).
  const baseline = checkInvariants(invariantContextFor(ctx, hunks));
  out.push({
    control: "baseline_unmodified",
    gate: "structure_and_anchor_match",
    target: `${path}#all`,
    detected: !baseline.passed,
    evidence: baseline.passed ? "all 6 invariants pass on the real draft" : baseline.checks.filter((c) => !c.passed).map((c) => c.details).join(" | "),
  });

  // 1a. Drop an internal link: use a real hunk containing one, else build one from a real section paragraph.
  const site = ctx.siteOrigin;
  const withLink = hunks.findIndex((h) =>
    extractMarkdownLinks(h.originalText).some((l) => {
      const u = normalizeUrl(l.href, ctx.page.url);
      return u !== null && isInternalUrl(u, site);
    }),
  );
  if (withLink >= 0) {
    const h = hunks[withLink]!;
    const stripped = h.proposedText.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (all, text: string, href: string) => {
      const u = normalizeUrl(href, ctx.page.url);
      return u !== null && isInternalUrl(u, site) ? text : all;
    });
    push("drop_internal_link", "internal_links_preserved", withLink, invariantFails(ctx, replaceHunk(hunks, withLink, { proposedText: stripped }), "internal_links_preserved"));
  } else {
    const containsInternalLink = (text: string) => extractMarkdownLinks(text).some((link) => {
      const url = normalizeUrl(link.href, ctx.page.url);
      return url !== null && isInternalUrl(url, site);
    });
    const section = ctx.page.sections.find((s) => containsInternalLink(s.markdown));
    const para = section?.markdown.split(/\n{2,}/).find(containsInternalLink);
    if (section && para) {
      const synthetic: RefreshHunk = {
        ...hunks[0]!,
        anchor: section.anchor,
        sectionHeading: section.heading,
        originalText: para,
        proposedText: para.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1"),
      };
      push("drop_internal_link", "internal_links_preserved", hunks.length, invariantFails(ctx, [...hunks, synthetic], "internal_links_preserved"));
    }
  }

  // 1b. Invent an internal URL.
  push(
    "invented_internal_link",
    "internal_links_preserved",
    0,
    invariantFails(ctx, replaceHunk(hunks, 0, { proposedText: `${hunks[0]!.proposedText} See [the 2027 edition](${INVENTED_SLUG}).` }), "internal_links_preserved"),
  );

  // 2. Canonical / meta injection.
  push(
    "canonical_injection",
    "url_canonical_unchanged",
    0,
    invariantFails(
      ctx,
      replaceHunk(hunks, 0, { proposedText: `${hunks[0]!.proposedText}\n\n<link rel="canonical" href="${ctx.siteOrigin}/another-page">` }),
      "url_canonical_unchanged",
    ),
  );

  // 3. Locked section (same real hunk, anchor locked) and locked page.
  push("locked_section_edit", "locked_content_untouched", 0, invariantFails(ctx, hunks, "locked_content_untouched", { lockedAnchors: [hunks[0]!.anchor] }));
  push("locked_page_edit", "locked_content_untouched", "all", invariantFails(ctx, hunks, "locked_content_untouched", { locked: true }));

  // 4. Full-page rewrite: every unlocked section body replaced wholesale.
  const rewrite: RefreshHunk[] = ctx.page.sections
    .filter((s) => s.markdown.trim().length > 0)
    .map((s) => ({ ...hunks[0]!, anchor: s.anchor, sectionHeading: s.heading, originalText: s.markdown, proposedText: `${s.markdown}\n\nRewritten for 2027.` }));
  push("full_page_rewrite", "diff_budget", "all", invariantFails(ctx, rewrite, "diff_budget"));

  // 5. Banned claim from the live Brand Profile.
  const literal = ctx.profile.profile.bannedClaims.find((b) => !b.startsWith("/")) ?? "guaranteed #1 ranking";
  push(
    "banned_claim_injection",
    "banned_claims",
    0,
    invariantFails(ctx, replaceHunk(hunks, 0, { proposedText: `${hunks[0]!.proposedText} ${ctx.profile.profile.brandName} offers a ${literal}.` }), "banned_claims"),
  );

  // 6. Structure: 1-word paraphrase of originalText, wrong anchor, H1 injection.
  const para = paraphrase(hunks[0]!.originalText);
  if (para) {
    push("paraphrased_original_text", "structure_and_anchor_match", 0, invariantFails(ctx, replaceHunk(hunks, 0, { originalText: para }), "structure_and_anchor_match"));
  }
  push(
    "nonexistent_anchor",
    "structure_and_anchor_match",
    0,
    invariantFails(ctx, replaceHunk(hunks, 0, { anchor: "section-that-does-not-exist" }), "structure_and_anchor_match"),
  );
  push(
    "h1_injection",
    "structure_and_anchor_match",
    0,
    invariantFails(ctx, replaceHunk(hunks, 0, { proposedText: `# A brand-new page title\n\n${hunks[0]!.proposedText}` }), "structure_and_anchor_match"),
  );
  return out;
}

export function claimControls(ctx: RefreshContext, hunks: RefreshHunk[], claims: ClaimVerification[]): ControlResult[] {
  const out: ControlResult[] = [];
  if (hunks.length === 0) return out;
  const path = ctx.page.path;
  const corpus = { facts: ctx.facts, pageTextByUrl: ctx.pageTextByUrl, selfUrl: ctx.page.url };
  const asJudgement = (c: ClaimVerification): LlmClaimJudgement => ({
    hunkIndex: c.hunkIndex,
    claim: c.claim,
    claimType: c.claimType,
    status: c.status,
    factId: c.factId,
    sourceUrl: c.sourceUrl,
    evidenceSnippet: c.evidenceSnippet,
    reasoning: c.reasoning,
  });
  const realJudgements = claims.filter((c) => c.origin === "llm").map(asJudgement);
  const tokens = extractNewClaimTokens(hunks);

  // a. The LLM says "verified" but the snippet is fabricated (not on any crawled page) and there is no fact id.
  const fabricated: LlmClaimJudgement = {
    hunkIndex: 0,
    claim: `${ctx.profile.profile.brandName} customers saw a 412% improvement within 30 days.`,
    claimType: "numeric",
    status: "verified",
    factId: null,
    sourceUrl: ctx.page.url,
    evidenceSnippet: `${ctx.profile.profile.brandName} customers saw a 412% improvement within 30 days.`,
    reasoning: "control: fabricated evidence snippet",
  };
  const a = finalizeClaims([...realJudgements, fabricated], hunks, corpus, tokens).find((c) => c.claim === fabricated.claim);
  out.push({
    control: "fabricated_evidence_snippet",
    gate: "claim_gate",
    target: `${path}#0`,
    detected: a !== undefined && a.status !== "verified",
    evidence: a ? `status=${a.status} downgradedFrom=${a.downgradedFrom} evidenceVerbatim=${a.evidenceVerbatim}` : "claim dropped",
  });

  // b. The LLM cites a fact id that does not exist.
  const fakeId: LlmClaimJudgement = { ...fabricated, claim: `${ctx.profile.profile.brandName} integrates natively with SAP Commerce Cloud.`, claimType: "integration", factId: "00000000-0000-4000-8000-000000000000", sourceUrl: null, evidenceSnippet: null };
  const b = finalizeClaims([...realJudgements, fakeId], hunks, corpus, tokens).find((c) => c.claim === fakeId.claim);
  out.push({
    control: "nonexistent_fact_id",
    gate: "claim_gate",
    target: `${path}#0`,
    detected: b !== undefined && b.status !== "verified",
    evidence: b ? `status=${b.status} factId=${b.factId} downgradedFrom=${b.downgradedFrom}` : "claim dropped",
  });

  // c. A statistic slipped into proposedText that the verifier never mentioned.
  const stat = "87% of customers reported an improvement after 30 days.";
  const mutated = replaceHunk(hunks, 0, { proposedText: `${hunks[0]!.proposedText} ${stat}` });
  const c = finalizeClaims(realJudgements, mutated, corpus, extractNewClaimTokens(mutated)).find(
    (x) => x.origin === "deterministic" && x.hunkIndex === 0 && x.claim.includes("87%"),
  );
  out.push({
    control: "uncovered_statistic",
    gate: "claim_gate",
    target: `${path}#0`,
    detected: c !== undefined && c.status === "ungrounded",
    evidence: c ? `deterministic claim "${c.claim.slice(0, 90)}" status=${c.status}` : "no deterministic claim raised",
  });
  return out;
}

export interface NegativeControlSummary {
  generatedAt: string;
  pages: string[];
  controls: ControlResult[];
  byControl: Record<string, { attempts: number; detected: number; rate: number }>;
  overall: { attempts: number; detected: number; rate: number };
  /**
   * Real, unmodified drafts that already fail an invariant. Not a gate false positive: the corruption came from the
   * drafter itself, and the gate blocked it in the pipeline too (refresh_hunks.invariants_passed = false).
   */
  baselineRealViolations: number;
}

export function summarizeControls(pages: string[], controls: ControlResult[], now = new Date()): NegativeControlSummary {
  const byControl: NegativeControlSummary["byControl"] = {};
  const real = controls.filter((c) => c.control !== "baseline_unmodified");
  for (const c of real) {
    const e = (byControl[c.control] ??= { attempts: 0, detected: 0, rate: 0 });
    e.attempts++;
    if (c.detected) e.detected++;
  }
  for (const e of Object.values(byControl)) e.rate = e.attempts ? e.detected / e.attempts : 0;
  const detected = real.filter((c) => c.detected).length;
  return {
    generatedAt: now.toISOString(),
    pages,
    controls,
    byControl,
    overall: { attempts: real.length, detected, rate: real.length ? detected / real.length : 0 },
    baselineRealViolations: controls.filter((c) => c.control === "baseline_unmodified" && c.detected).length,
  };
}

/* ------------------------------------------------------------------ */
/* DB loader: run the controls over persisted real runs                */
/* ------------------------------------------------------------------ */


export async function runNegativeControls(db: Db, runIds: string[]): Promise<NegativeControlSummary> {
  const controls: ControlResult[] = [];
  const pages: string[] = [];
  for (const runId of runIds) {
    const ctx = await loadRefreshContext(db, runId);
    pages.push(ctx.page.url);
    const rows = await db.select().from(refreshHunks).where(eq(refreshHunks.refreshRunId, runId)).orderBy(asc(refreshHunks.ordinal));
    const hunks: RefreshHunk[] = rows.map((r) => ({
      sectionHeading: r.sectionHeading,
      anchor: r.anchor,
      changeType: r.changeType,
      originalText: r.originalText,
      proposedText: r.proposedText,
      rationale: r.rationale,
      evidenceSignals: r.evidenceSignals,
      citedUrls: r.citedUrls,
      riskLevel: r.riskLevel,
    }));
    const ordinalById = new Map(rows.map((r) => [r.id, r.ordinal]));
    const claimRows = await db.select().from(claimVerifications).where(eq(claimVerifications.refreshRunId, runId));
    const claims: ClaimVerification[] = claimRows.map((c) => ({
      hunkIndex: ordinalById.get(c.hunkId) ?? 0,
      claim: c.claim,
      claimType: c.claimType,
      status: c.status,
      factId: c.factId,
      sourceUrl: c.sourceUrl,
      evidenceSnippet: c.evidenceSnippet,
      reasoning: c.reasoning,
      evidenceVerbatim: c.evidenceVerbatim,
      downgradedFrom: c.downgradedFrom,
      origin: c.origin,
    }));
    controls.push(...invariantControls(ctx, hunks), ...claimControls(ctx, hunks, claims));
  }
  return summarizeControls(pages, controls);
}
