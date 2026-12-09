import { describe, expect, it } from "vitest";
import {
  batchTones,
  categoryLabel,
  engineColumns,
  groupExcluded,
  highlightSegments,
  isFullAnswer,
  mentionHeadline,
  modelName,
  namedHeadline,
  plainAnswer,
  providerName,
  sampleTones,
  samplesBySlot,
  shortId,
  slotOrder,
  stabilityDots,
  stabilityTone,
  urlLabel,
} from "./aeo";

const sample = (engine: string, model: string, engineFamily: string, fallbackFrom: string | null = null) => ({
  engine,
  model,
  engineFamily,
  fallbackFrom,
});

describe("stability tone", () => {
  it("0/3 is a gap, k/3 partial, 3/3 full, no successful sample is none", () => {
    expect(stabilityTone(0, 3)).toBe("gap");
    expect(stabilityTone(1, 3)).toBe("partial");
    expect(stabilityTone(2, 3)).toBe("partial");
    expect(stabilityTone(3, 3)).toBe("full");
    expect(stabilityTone(0, 0)).toBe("none");
    // label is k/okRuns: 2 of 2 successful samples is full even if a third errored
    expect(stabilityTone(2, 2)).toBe("full");
  });

  it("dots: one per successful sample, filled for mentions", () => {
    expect(stabilityDots(0, 3)).toEqual([false, false, false]);
    expect(stabilityDots(2, 3)).toEqual([true, true, false]);
    expect(stabilityDots(0, 0)).toEqual([]);
  });
});

describe("matrix shaping", () => {
  const rows = [
    {
      slots: [
        { slot: "engine_a", samples: [sample("claude-cli:sonnet(claude-sonnet-5-5)", "claude-sonnet-5-5", "anthropic")] },
        { slot: "engine_b", samples: [sample("codex-cli:gpt-6.2-sol", "gpt-6.2-sol", "openai")] },
      ],
    },
    {
      slots: [
        { slot: "engine_a", samples: [sample("claude-cli:sonnet(claude-sonnet-5-5)", "claude-sonnet-5-5", "anthropic")] },
        {
          slot: "engine_b",
          samples: [
            sample("claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)", "claude-haiku-5-5", "anthropic", "codex-cli"),
            sample("codex-cli:gpt-6.2-sol", "gpt-6.2-sol", "openai"),
          ],
        },
      ],
    },
  ];

  it("keeps slot order and groups samples per slot", () => {
    expect(slotOrder(rows)).toEqual(["engine_a", "engine_b"]);
    const by = samplesBySlot(rows);
    expect(by.get("engine_a")).toHaveLength(2);
    expect(by.get("engine_b")).toHaveLength(3);
  });

  it("labels each column with the API's primary engine string and its model, listing fallbacks separately", () => {
    const engineSlots = [
      { slot: "engine_a", engines: ["claude-cli:sonnet(claude-sonnet-5-5)"], runs: 24, okRuns: 24, errorRuns: 0, mentions: 0, fallbackRuns: 0 },
      {
        slot: "engine_b",
        engines: ["codex-cli:gpt-6.2-sol", "claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)"],
        runs: 24,
        okRuns: 24,
        errorRuns: 0,
        mentions: 0,
        fallbackRuns: 1,
      },
    ];
    const cols = engineColumns(slotOrder(rows), engineSlots, samplesBySlot(rows));
    expect(cols.map((c) => [c.slot, c.engine, c.model, c.family])).toEqual([
      ["engine_a", "claude-cli:sonnet(claude-sonnet-5-5)", "claude-sonnet-5-5", "anthropic"],
      ["engine_b", "codex-cli:gpt-6.2-sol", "gpt-6.2-sol", "openai"],
    ]);
    expect(cols[1]?.otherEngines).toEqual(["claude-cli:haiku(claude-haiku-5-5) (fallback from codex-cli)"]);
    expect(cols[1]?.fallbackRuns).toBe(1);
  });

  it("skips slots the summary does not know", () => {
    expect(engineColumns(["engine_z"], [], new Map())).toEqual([]);
  });
});

describe("headline and labels", () => {
  it("states mentions over successful answers", () => {
    expect(mentionHeadline("Maintouch", 0, 48)).toBe("Maintouch is named in 0 of 48 answers");
    expect(mentionHeadline("Acme", 1, 1)).toBe("Acme is named in 1 of 1 answer");
    expect(mentionHeadline("Acme", 0, 0)).toMatch(/unknown/);
  });

  it("category labels are sentence case", () => {
    expect(categoryLabel("analytics_platform")).toBe("Analytics platform");
    expect(categoryLabel("ai_engine")).toBe("AI engine");
    expect(categoryLabel("brand_new_kind")).toBe("Brand new kind");
  });

  it("groups excluded names by category, strongest group first", () => {
    const groups = groupExcluded([
      { name: "ChatGPT", runs: 8, category: "ai_engine" },
      { name: "GA4", runs: 12, category: "analytics_platform" },
      { name: "Google Search Console", runs: 13, category: "analytics_platform" },
      { name: "Perplexity", runs: 6, category: "ai_engine" },
    ]);
    expect(groups.map((g) => g.label)).toEqual(["Analytics platform", "AI engine"]);
    expect(groups[0]?.items.map((i) => i.name)).toEqual(["Google Search Console", "GA4"]);
  });

  it("short ids and full-answer detection", () => {
    expect(shortId("9deccf6c-5d7d-4884-a64a-e540f76c12e2")).toBe("9deccf6c");
    expect(shortId(null)).toBe("—");
    expect(isFullAnswer("short", 5)).toBe(true);
    expect(isFullAnswer("x".repeat(360), 3018)).toBe(false);
  });
});

describe("hero and engine names", () => {
  it("the hero line counts successful answers", () => {
    expect(namedHeadline(0, 48)).toBe("Named in 0 of 48 answers");
    expect(namedHeadline(1, 1)).toBe("Named in 1 of 1 answer");
    expect(namedHeadline(0, 0)).toBe("No usable answers in this batch");
  });

  it("model ids read as people say them", () => {
    expect(modelName("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(modelName("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(modelName("gpt-6.2-sol")).toBe("GPT 6.2 Sol");
    expect(modelName("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(modelName("claude-3-5-sonnet-20241022")).toBe("Claude 3.5 Sonnet");
    expect(modelName("")).toBeNull();
    expect(modelName(null)).toBeNull();
  });

  it("provider families are spelled like the companies", () => {
    expect(providerName("anthropic")).toBe("Anthropic");
    expect(providerName("openai")).toBe("OpenAI");
    expect(providerName("some_lab")).toBe("Some lab");
    expect(providerName(null)).toBeNull();
  });
});

describe("answers", () => {
  it("splits out every brand mention, case-insensitive, longest term first", () => {
    expect(highlightSegments("Try Maintouch or maintouch.com today", ["Maintouch", "maintouch.com"])).toEqual([
      { text: "Try ", hit: false },
      { text: "Maintouch", hit: true },
      { text: " or ", hit: false },
      { text: "maintouch.com", hit: true },
      { text: " today", hit: false },
    ]);
    expect(highlightSegments("No brand here (a+b)", ["Maintouch", null, "a+b"])).toEqual([
      { text: "No brand here (", hit: false },
      { text: "a+b", hit: true },
      { text: ")", hit: false },
    ]);
    expect(highlightSegments("plain", [])).toEqual([{ text: "plain", hit: false }]);
    expect(highlightSegments("", ["x"])).toEqual([]);
  });

  it("answers read as plain text, words unchanged", () => {
    expect(plainAnswer("# Shortlist\n\nUse **Peec AI** or `robots.txt`.\n\n\n## 1. Next")).toBe("Shortlist\nUse Peec AI or robots.txt.\n1. Next");
    expect(plainAnswer("a * b and 2*3")).toBe("a * b and 2*3");
    expect(plainAnswer("cut mid **Write")).toBe("cut mid Write");
  });

  it("labels cited URLs by host and path", () => {
    expect(urlLabel("https://www.semrush.com/")).toBe("semrush.com");
    expect(urlLabel("https://ahrefs.com/brand-radar/")).toBe("ahrefs.com/brand-radar");
    expect(urlLabel(`https://x.test/${"a".repeat(80)}`, 20)).toBe("x.test/aaaaaaaaaaaa…");
    expect(urlLabel("not a url")).toBe("not a url");
  });

  it("one pixel per sample in run order; failed probes are their own tone", () => {
    const s = (runIndex: number, brandMentioned: boolean, status = "ok") => ({ runIndex, brandMentioned, status });
    expect(sampleTones([s(2, true), s(1, false), s(3, false, "error")])).toEqual(["idle", "ok", "bad"]);
    const rows = [
      { slots: [{ slot: "a", samples: [s(1, false)] }, { slot: "b", samples: [s(1, true)] }] },
      { slots: [{ slot: "a", samples: [s(1, true)] }, { slot: "b", samples: [s(1, false)] }] },
    ];
    expect(batchTones(rows, ["a", "b"])).toEqual(["idle", "ok", "ok", "idle"]);
  });
});
