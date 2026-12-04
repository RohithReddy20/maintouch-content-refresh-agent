import { describe, expect, it } from "vitest";
import {
  categoryLabel,
  engineColumns,
  groupExcluded,
  isFullAnswer,
  mentionHeadline,
  samplesBySlot,
  shortId,
  slotOrder,
  stabilityDots,
  stabilityTone,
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
