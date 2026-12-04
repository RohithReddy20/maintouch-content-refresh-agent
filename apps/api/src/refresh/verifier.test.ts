import { describe, expect, it } from "vitest";
import type { ClaimVerifierOutput, RefreshHunk } from "@maintouch/shared";
import { MockProvider } from "../llm/mock.js";
import { cannedClaims, cannedDraft, memoryContext, SNIPPETS } from "./test-fixtures.js";
import { verifyClaims } from "./verifier.js";

const meta = { workspaceId: "ws", refreshRunId: "run", runStepId: "step" };

describe("verifyClaims", () => {
  it("sends hunks, deterministic tokens, the fact store and verbatim cited pages; flags uncrawled citations", async () => {
    const ctx = memoryContext();
    const hunks = cannedDraft(ctx.site, ctx.factId).hunks;
    const uncrawled = "https://elsewhere.example/report";
    const withUncrawled: RefreshHunk[] = [{ ...hunks[0]!, citedUrls: [ctx.site.urls.platform, uncrawled] }, hunks[1]!, hunks[2]!];
    const llm = new MockProvider({ responses: { ClaimVerifierOutput: cannedClaims(ctx.site, ctx.factId) } });

    const res = await verifyClaims(llm, ctx, withUncrawled, meta);
    const call = llm.calls[0]!;
    expect([call.purpose, call.tier, call.schemaName]).toEqual(["verify_claims", "standard", "ClaimVerifierOutput"]);
    expect(call.meta).toEqual({ ...meta, purpose: "verify_claims" });
    expect(call.prompt).toContain(`<originalText>\n${SNIPPETS.aeoTechniques}\n</originalText>`);
    expect(call.prompt).toContain(withUncrawled[0]!.proposedText);
    expect(call.prompt).toContain(`<cited_page url="${ctx.site.urls.platform}" crawled="true">`);
    expect(call.prompt).toContain(`${SNIPPETS.platformFact} to publish refreshed content.`);
    expect(call.prompt).toContain(`<cited_page url="${uncrawled}" crawled="false">NOT CRAWLED`);
    expect(call.prompt).toContain("<page_under_refresh>");
    expect(call.cachedContext).toContain(`[fact:${ctx.factId}]`);
    expect(call.cachedContext).toContain(`evidence: "${SNIPPETS.platformFact}"`);
    expect(res.uncrawledCitedUrls).toEqual([uncrawled]);

    expect(res.llmClaimCount).toBe(2);
    const integration = res.claims.find((c) => c.claimType === "integration")!;
    expect(integration.status).toBe("verified");
    expect(integration.factId).toBe(ctx.factId);
  });

  it("applies the deterministic gate: fabricated snippets are downgraded and uncovered new numbers become claims", async () => {
    const ctx = memoryContext();
    const base = cannedDraft(ctx.site, ctx.factId).hunks;
    const statHunk: RefreshHunk = {
      ...base[2]!,
      proposedText: "Acme monitors your existing pages and lifts refreshed-page clicks by 37% within 6 weeks.",
      citedUrls: [],
    };
    const output: ClaimVerifierOutput = {
      claims: [
        {
          hunkIndex: 0,
          claim: "Acme integrates with HubSpot and Webflow",
          claimType: "integration",
          status: "verified",
          factId: null,
          sourceUrl: ctx.site.urls.platform,
          evidenceSnippet: "Acme offers a native two-way HubSpot sync",
          reasoning: "fabricated snippet",
        },
        {
          hunkIndex: 9,
          claim: "out of range hunk",
          claimType: "other",
          status: "verified",
          factId: null,
          sourceUrl: null,
          evidenceSnippet: null,
          reasoning: "",
        },
      ],
    };
    const llm = new MockProvider({ responses: { ClaimVerifierOutput: output } });
    const res = await verifyClaims(llm, ctx, [base[0]!, base[1]!, statHunk], meta);

    expect(res.tokens.some((t) => t.hunkIndex === 2 && t.token.includes("37"))).toBe(true);
    const downgraded = res.claims.find((c) => c.origin === "llm")!;
    expect(downgraded.status).toBe("needs_review");
    expect(downgraded.downgradedFrom).toBe("verified");
    expect(downgraded.evidenceVerbatim).toBe(false);
    expect(res.claims.some((c) => c.claim === "out of range hunk")).toBe(false);
    const stat = res.claims.find((c) => c.origin === "deterministic" && c.hunkIndex === 2)!;
    expect(stat.status).toBe("ungrounded");
    expect(stat.claim).toContain("37%");
  });
});
