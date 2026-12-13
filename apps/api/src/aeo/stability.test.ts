import { describe, expect, it } from "vitest";
import type { AeoProbeObservation } from "@maintouch/shared";
import { hasRepeatedSamples, computeStability, nonCompetitorCategory, summarizeProbeRows, type ProbeRowLite } from "./stability.js";

function obs(partial: Partial<AeoProbeObservation> = {}): AeoProbeObservation {
  return {
    brandMentioned: false,
    mentionCount: 0,
    firstMentionOffset: null,
    brandCited: false,
    citedUrls: [],
    citedDomains: [],
    competitorsMentioned: [],
    ...partial,
  };
}

function row(p: Partial<ProbeRowLite> & Pick<ProbeRowLite, "promptId" | "engineSlot" | "runIndex">): ProbeRowLite {
  const mentioned = p.brandMentioned ?? false;
  return {
    engine: p.engineSlot === "engine_a" ? "claude-cli:sonnet" : "codex-cli:gpt-5.5",
    status: "ok",
    brandMentioned: mentioned,
    brandCited: false,
    observation: obs({ brandMentioned: mentioned }),
    costUsd: 0.01,
    costIsEstimate: false,
    inputTokens: 100,
    outputTokens: 400,
    latencyMs: 2000,
    fallbackFrom: null,
    ...p,
  };
}

const rows: ProbeRowLite[] = [
  row({ promptId: "p1", engineSlot: "engine_a", runIndex: 1, brandMentioned: true, observation: obs({ brandMentioned: true, citedDomains: ["maintouch.com", "tryprofound.com"], competitorsMentioned: ["Profound"] }), brandCited: true }),
  row({ promptId: "p1", engineSlot: "engine_a", runIndex: 2, brandMentioned: true, observation: obs({ brandMentioned: true, citedDomains: ["tryprofound.com"], competitorsMentioned: ["Profound", "Peec AI"] }) }),
  row({ promptId: "p1", engineSlot: "engine_a", runIndex: 3, brandMentioned: false, observation: obs({ competitorsMentioned: ["profound"] }) }),
  row({ promptId: "p1", engineSlot: "engine_b", runIndex: 1 }),
  row({
    promptId: "p1",
    engineSlot: "engine_b",
    runIndex: 2,
    engine: "claude-cli:haiku (fallback from codex-cli)",
    fallbackFrom: "codex-cli",
    costIsEstimate: true,
    costUsd: 0.002,
  }),
  row({ promptId: "p1", engineSlot: "engine_b", runIndex: 3, status: "error", engine: "error:engine_b", costUsd: 0, inputTokens: 0, outputTokens: 0 }),
  row({ promptId: "p2", engineSlot: "engine_a", runIndex: 1 }),
];

describe("computeStability", () => {
  it("labels k/n per prompt × engine slot over successful runs, keeping exact engine strings", () => {
    const s = computeStability(rows);
    const a = s.find((x) => x.promptId === "p1" && x.engine === "claude-cli:sonnet");
    expect(a).toMatchObject({ runs: 3, mentions: 2, label: "2/3" });
    expect(a?.mentionRate).toBeCloseTo(0.6667, 4);
    const b = s.find((x) => x.promptId === "p1" && x.engine.includes("codex-cli:gpt-5.5"));
    // error row is excluded from the denominator; fallback engine string is preserved alongside the primary
    expect(b).toMatchObject({ runs: 2, mentions: 0, label: "0/2" });
    expect(b?.engine).toBe("claude-cli:haiku (fallback from codex-cli) | codex-cli:gpt-5.5");
  });
});

describe("summarizeProbeRows", () => {
  const prompts = [
    { id: "p1", text: "Which tools track AI visibility?", intent: "vendor_shortlist", topic: "ai visibility" },
    { id: "p2", text: "How do I get cited in AI Overviews?", intent: "how_to", topic: "ai overviews" },
  ];
  const s = summarizeProbeRows("batch-1", rows, prompts);

  it("aggregates per prompt across engines", () => {
    const p1 = s.prompts.find((p) => p.promptId === "p1")!;
    expect(p1).toMatchObject({ runs: 6, okRuns: 5, errorRuns: 1, mentions: 2, label: "2/5", citedRuns: 1 });
    expect(p1.mentionRate).toBeCloseTo(0.4, 4);
    expect(p1.topCitedDomains[0]).toEqual({ name: "tryprofound.com", runs: 2 });
    // case-insensitive per-run counting: "Profound" ×2 + "profound" ×1
    expect(p1.topCompetitors[0]).toEqual({ name: "Profound", runs: 3 });
    expect(p1.byEngine).toHaveLength(2);
    expect(p1.costUsd).toBeCloseTo(0.042, 6);
    expect(p1.costIsEstimate).toBe(true);
  });

  it("reports overall rates, engine slots, exact engines used and cost split", () => {
    expect(s.overall).toMatchObject({ runs: 7, okRuns: 6, errorRuns: 1, mentions: 2, citedRuns: 1 });
    expect(s.overall.mentionRate).toBeCloseTo(0.3333, 4);
    // by successful-run count, ties alphabetical; the fallback engine string is reported verbatim
    expect(s.enginesUsed).toEqual(["claude-cli:sonnet", "claude-cli:haiku (fallback from codex-cli)", "codex-cli:gpt-5.5"]);
    const b = s.engineSlots.find((e) => e.slot === "engine_b")!;
    expect(b).toMatchObject({ runs: 3, okRuns: 2, errorRuns: 1, fallbackRuns: 1 });
    expect(s.cost.estimatedUsd).toBeCloseTo(0.002, 6);
    expect(s.cost.reportedUsd).toBeCloseTo(0.05, 6);
    expect(s.cost.totalUsd).toBeCloseTo(0.052, 6);
  });

  it("returns null rates when nothing succeeded", () => {
    const failed = summarizeProbeRows("b", [row({ promptId: "p2", engineSlot: "engine_a", runIndex: 1, status: "error" })], prompts);
    expect(failed.prompts[0]?.mentionRate).toBeNull();
    expect(failed.overall.mentionRate).toBeNull();
  });
});

describe("non-competitor filter (M1 eval §7)", () => {
  it("classifies analytics, review sites, AI engines, communities and the own brand", () => {
    expect(nonCompetitorCategory("GA4")).toBe("analytics_platform");
    expect(nonCompetitorCategory("Google Search Console")).toBe("analytics_platform");
    expect(nonCompetitorCategory("G2")).toBe("review_site");
    expect(nonCompetitorCategory("Capterra")).toBe("review_site");
    expect(nonCompetitorCategory("ChatGPT")).toBe("ai_engine");
    expect(nonCompetitorCategory("Reddit")).toBe("community_or_media");
    expect(nonCompetitorCategory("Maintouch", ["Maintouch", "maintouch.com"])).toBe("own_brand");
    expect(nonCompetitorCategory("Profound")).toBeNull();
    expect(nonCompetitorCategory("Peec AI")).toBeNull();
    expect(nonCompetitorCategory("Ahrefs Brand Radar")).toBeNull();
  });

  it("honors the site's actual competitive set and retains non-Latin names", () => {
    const samples = [row({ promptId: "p1", engineSlot: "a", runIndex: 1,
      observation: obs({ competitorsMentioned: ["GitHub", "谷歌", "百度", "G2", "Own Co"] }) })];
    const summary = summarizeProbeRows("site", samples, [{ id: "p1", text: "t", intent: "i", topic: "x" }], 5, { knownCompetitors: ["GitHub", "Own Co"], ownBrandNames: ["Own Co"] });
    expect(summary.topCompetitors.map(({ name }) => name).sort()).toEqual(["GitHub", "谷歌", "百度"].sort());
    expect(summary.excludedNonCompetitors.map(({ name }) => name).sort()).toEqual(["G2", "Own Co"]);
  });

  it("keeps only competing vendors in topCompetitors and reports the excluded names with categories", () => {
    const rows = [
      row({ promptId: "p1", engineSlot: "engine_a", runIndex: 1, observation: obs({ competitorsMentioned: ["Profound", "GA4", "G2", "Otterly.AI"] }) }),
      row({ promptId: "p1", engineSlot: "engine_a", runIndex: 2, observation: obs({ competitorsMentioned: ["OtterlyAI", "ChatGPT", "Maintouch"] }) }),
      row({ promptId: "p1", engineSlot: "engine_b", runIndex: 1, observation: obs({ competitorsMentioned: ["Otterly.ai", "Capterra"] }) }),
    ];
    const s = summarizeProbeRows("b", rows, [{ id: "p1", text: "t", intent: "i", topic: "x" }], 5, { ownBrandNames: ["Maintouch"] });
    expect(s.topCompetitors).toEqual([
      { name: "Otterly.AI", runs: 3 },
      { name: "Profound", runs: 1 },
    ]);
    expect(s.prompts[0]!.topCompetitors.map((c) => c.name)).toEqual(["Otterly.AI", "Profound"]);
    expect(Object.fromEntries(s.excludedNonCompetitors.map((c) => [c.name, c.category]))).toEqual({
      GA4: "analytics_platform",
      G2: "review_site",
      ChatGPT: "ai_engine",
      Maintouch: "own_brand",
      Capterra: "review_site",
    });
  });
});

it("keeps single answers, failures and mixed models exploratory", () => {
  const a = row({ promptId: "p", engineSlot: "a", runIndex: 0 });
  const b = { ...a, runIndex: 1 };
  expect(hasRepeatedSamples([a], ["a"])).toBe(false);
  expect(hasRepeatedSamples([a, b], ["a", "b"])).toBe(false);
  expect(hasRepeatedSamples([a, { ...b, status: "error" }], ["a"])).toBe(false);
  expect(hasRepeatedSamples([a, { ...b, model: "different" }], ["a"])).toBe(false);
  expect(hasRepeatedSamples([a, { ...b, fallbackFrom: "first" }], ["a"])).toBe(false);
  expect(hasRepeatedSamples([a, b], ["a"])).toBe(true);
});
