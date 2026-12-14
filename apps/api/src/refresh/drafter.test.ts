import { describe, expect, it } from "vitest";
import type { DraftOutput, RefreshHunk } from "@maintouch/shared";
import { MockProvider } from "../llm/mock.js";
import { draftHunks, draftPromptInput, summarizeDraftInputs, type RepairOutput } from "./drafter.js";
import { buildDraftPrompt, DRAFTER_SYSTEM, PROMPT_VERSION, VERIFIER_SYSTEM } from "./prompts.js";
import { AEO_PROMPT_TEXT, cannedDraft, memoryContext, SNIPPETS, STRIKING_QUERY } from "./test-fixtures.js";

const NOW = new Date("2026-12-04T09:00:00Z");
const meta = { workspaceId: "ws", refreshRunId: "run", runStepId: "step" };

it("keeps quotation scope explicit for conditions, table headings and combined assertions", () => {
  expect(VERIFIER_SYSTEM).toContain("following sentence");
  expect(VERIFIER_SYSTEM).toContain("column header");
  expect(VERIFIER_SYSTEM).toContain("noncontiguous cells");
  expect(VERIFIER_SYSTEM).toContain("named plan at that price");
  expect(VERIFIER_SYSTEM).toContain("actions the source says a person reviews");
});

it("distinguishes incomplete sample data and matched prompts without successful samples", () => {
  const ctx = memoryContext();
  ctx.gsc = { ...ctx.gsc!, comparable: false };
  ctx.aeoEvidence[0]!.perEngine = [];
  expect(summarizeDraftInputs(ctx)).toMatchObject({
    comparison: "incomplete", searchSource: "fixture_replay", prompts: 1, answerSamples: 0,
  });
  ctx.gsc = null;
  ctx.priority = { ...ctx.priority!, gscSource: "live_oauth" };
  expect(summarizeDraftInputs(ctx)).toMatchObject({ comparison: "none", searchSource: "live_oauth", strikingQueries: 1 });
});

describe("buildDraftPrompt", () => {
  const ctx = memoryContext();
  const parts = buildDraftPrompt(draftPromptInput(ctx, NOW));

  it("lists every section with anchor, heading, level, locked flag and the verbatim body", () => {
    ctx.page.sections.forEach((s, i) => {
      expect(parts.prompt).toContain(`<section index="${i}" anchor="${s.anchor}" level="${s.level}"`);
      expect(parts.prompt).toContain(`<body>\n${s.markdown}\n</body>`);
    });
    expect(parts.prompt).toContain('anchor="get-started" level="2" heading="Get started" locked="true"');
    expect(parts.prompt).toContain('anchor="__intro" level="1" heading="" locked="false"');
  });

  it("includes page metadata, today's date and the stale-year hint", () => {
    expect(parts.prompt).toContain(`URL: ${ctx.page.url}`);
    expect(parts.prompt).toContain(`H1: ${ctx.page.h1}`);
    expect(parts.prompt).toContain("Published: 2024-03-01 · Last modified: 2024-06-01");
    expect(parts.prompt).toContain("Today's date: 2026-12-04");
    expect(parts.prompt).toMatch(/- 2024 ×1 in section "__intro"/);
  });

  it("includes GSC evidence labelled as Fixture Replay and multi-sample AEO k/3 rates with competitors", () => {
    expect(parts.prompt).toContain("source: GSC Fixture Replay");
    expect(parts.prompt).toContain(`"${STRIKING_QUERY}" — position 11.4, 3200 impressions`);
    expect(parts.prompt).toContain("Clicks: 210");
    expect(parts.prompt).toContain(`Prompt: "${AEO_PROMPT_TEXT}"`);
    expect(parts.prompt).toContain("engine_a 1/3 [fixture:a]; engine_b 0/3 [fixture:b]");
    expect(parts.prompt).toContain("competitors named in answers: Rivalytics");
    expect(parts.prompt).toContain("aeoGap=0.800");
  });

  it("puts the brand profile and fact store (with fact ids + source URLs) in the cached context", () => {
    expect(parts.cachedContext).toContain(`[fact:${ctx.factId}] (integration) Acme integrates with HubSpot and Webflow.`);
    expect(parts.cachedContext).toContain(`source: ${ctx.site.urls.platform}`);
    expect(parts.cachedContext).toContain("BANNED claims");
    expect(parts.cachedContext).toContain("- guaranteed #1 ranking");
    expect(parts.cachedContext).toContain('"Every suggestion is a small, reviewable edit rather than a rewrite."');
    expect(parts.cachedContext).toContain(`- ${ctx.site.urls.aeoChecklist} — Answer Engine Optimization Checklist [blog]`);
  });

  it("keeps system + cachedContext byte-identical across pages (prompt-cache friendly) and page data out of them", () => {
    const other = memoryContext(ctx.site);
    other.page = { ...other.page, url: `${ctx.site.siteUrl}/blogs/other`, title: "Other", sections: [other.page.sections[0]!] };
    const otherParts = buildDraftPrompt(draftPromptInput(other, new Date("2026-12-05T00:00:00Z")));
    expect(otherParts.system).toBe(parts.system);
    expect(otherParts.cachedContext).toBe(parts.cachedContext);
    expect(otherParts.prompt).not.toBe(parts.prompt);
    for (const s of ctx.page.sections) if (s.markdown) expect(parts.cachedContext).not.toContain(s.markdown);
    expect(parts.system + parts.cachedContext).not.toContain("2026-12-04");
    expect(parts.system).toBe(DRAFTER_SYSTEM.replace("{diffBudget}", "45%"));
    expect(PROMPT_VERSION).toMatch(/^refresh-prompts@/);
  });

  it("retains the prior evidence guards while generalizing the website audience", () => {
    expect(PROMPT_VERSION).toBe("refresh-prompts@2026-12-13.v6");
    expect(DRAFTER_SYSTEM).toContain("KEEP the source's original year");
    expect(DRAFTER_SYSTEM).toContain("Pricing and offer copy is locked");
    expect(DRAFTER_SYSTEM).toContain("AT MOST 2 sentences");
    expect(DRAFTER_SYSTEM).toContain("actual site's industry, audience and voice");
    expect(DRAFTER_SYSTEM).toContain("empty array when no relevant queries or prompts were measured");
  });

  it("states the hard rules the deterministic checker enforces", () => {
    for (const rule of [
      "character-for-character",
      "Σ max(len(originalText), len(proposedText))",
      "Preserve every link",
      'locked="true"',
      "Never invent statistics",
      "update_date_refs: ONLY when",
      "add_aeo_answer",
    ]) {
      expect(parts.system).toContain(rule);
    }
  });
});

describe("draftHunks", () => {
  it("drafts with tier standard / purpose draft_hunks and skips repair when every hunk passes", async () => {
    const ctx = memoryContext();
    const llm = new MockProvider({ responses: { DraftOutput: cannedDraft(ctx.site, ctx.factId) } });
    const res = await draftHunks(llm, ctx, meta, { now: NOW });
    expect(llm.calls.map((c) => [c.purpose, c.tier, c.schemaName])).toEqual([["draft_hunks", "standard", "DraftOutput"]]);
    expect(llm.calls[0]!.meta).toEqual({ ...meta, purpose: "draft_hunks" });
    expect(res.initialReport.passed).toBe(true);
    expect(res.finalReport).toEqual(res.initialReport);
    expect(res.repair.attempted).toBe(false);
    expect(res.draft.hunks).toHaveLength(3);
  });

  it("drops an exact repeat and reindexes checks for the remaining edits", async () => {
    const ctx = memoryContext();
    const draft = cannedDraft(ctx.site, ctx.factId);
    const original = draft.hunks[0]!;
    draft.hunks[0] = { ...original, proposedText: original.originalText };
    const result = await draftHunks(new MockProvider({ responses: { DraftOutput: draft } }), ctx, meta);
    expect(result.initialDraft.hunks).toHaveLength(3);
    expect(result.draft.hunks).toEqual(draft.hunks.slice(1));
    expect(result.finalReport.hunkPassed).toHaveLength(2);
    expect(result.draft.noChangeReason).toBeFalsy();
  });

  it("repairs only hunks failing anchor/verbatim or link checks, once, and keeps both reports", async () => {
    const ctx = memoryContext();
    const good = cannedDraft(ctx.site, ctx.factId);
    const linkSentence = `Every suggestion is a small, reviewable edit rather than a rewrite. Learn more on the [platform overview](${ctx.site.urls.platform}).`;
    const paraphrased: RefreshHunk = { ...good.hunks[1]!, originalText: "In 2024 most marketing teams relied on manual audits." };
    const dropsLink: RefreshHunk = {
      ...good.hunks[2]!,
      originalText: linkSentence,
      proposedText: "Every suggestion is a small, reviewable edit — never a rewrite.",
    };
    const firstPass: DraftOutput = { ...good, hunks: [good.hunks[0]!, paraphrased, dropsLink] };
    const fixedLink: RefreshHunk = {
      ...dropsLink,
      proposedText: `Every suggestion is a small, reviewable edit — never a rewrite. Learn more on the [platform overview](${ctx.site.urls.platform}).`,
    };
    const repair: RepairOutput = {
      repairs: [
        { hunkIndex: 1, hunk: good.hunks[1]! },
        { hunkIndex: 2, hunk: fixedLink },
        { hunkIndex: 0, hunk: { ...good.hunks[0]!, proposedText: "unrequested rewrite" } },
      ],
    };
    const llm = new MockProvider({ responses: { DraftOutput: firstPass, RepairOutput: repair } });
    const res = await draftHunks(llm, ctx, meta, { now: NOW });

    expect(llm.calls.map((c) => c.purpose)).toEqual(["draft_hunks", "repair_hunks"]);
    const [draftCall, repairCall] = llm.calls;
    // The repair call reuses the drafter's cached prefix.
    expect(repairCall!.system).toBe(draftCall!.system);
    expect(repairCall!.cachedContext).toBe(draftCall!.cachedContext);
    expect(repairCall!.prompt).toContain(`<section_body anchor="__intro">\n${ctx.page.sections[0]!.markdown}\n</section_body>`);
    expect(repairCall!.prompt).toContain("original_not_found");
    expect(repairCall!.prompt).toContain("internal_links_preserved failed");
    expect(repairCall!.prompt).not.toContain('<failed_hunk index="0">');

    expect(res.initialReport.passed).toBe(false);
    expect(res.initialReport.hunkPassed).toEqual([true, false, false]);
    const failedIds = res.initialReport.checks.filter((c) => !c.passed).map((c) => c.id).sort();
    expect(failedIds).toEqual(["internal_links_preserved", "structure_and_anchor_match"]);
    expect(res.initialLocateErrors.map((e) => e.hunkIndex)).toEqual([1]);

    expect(res.repair.items.map((i) => i.hunkIndex)).toEqual([1, 2]);
    expect(res.repair.items[0]!.before.originalText).toBe(paraphrased.originalText);
    expect(res.repair.replaced).toEqual([1, 2]);
    expect(res.repair.ignored).toEqual([0]);
    expect(res.finalReport.passed).toBe(true);
    expect(res.draft.hunks[0]).toEqual(good.hunks[0]);
    expect(res.draft.hunks[1]!.originalText).toBe(SNIPPETS.intro2024);
    expect(res.initialDraft.hunks[1]).toEqual(paraphrased);
  });

  it("keeps the first-pass hunks (and records the error) when the repair call fails", async () => {
    const ctx = memoryContext();
    const good = cannedDraft(ctx.site, ctx.factId);
    const broken: DraftOutput = { ...good, hunks: [{ ...good.hunks[0]!, anchor: "no-such-section" }] };
    const llm = new MockProvider({
      responder: (call) => {
        if (call.purpose === "repair_hunks") throw new Error("repair model unavailable");
        return broken;
      },
    });
    const res = await draftHunks(llm, ctx, meta, { now: NOW });
    expect(res.repair.attempted).toBe(true);
    expect(res.repair.error).toContain("repair model unavailable");
    expect(res.draft.hunks).toEqual(broken.hunks);
    expect(res.finalReport.passed).toBe(false);
    expect(res.finalReport).toEqual(res.initialReport);
  });
});
