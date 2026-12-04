import { describe, expect, it } from "vitest";
import type { AeoPrompt } from "@maintouch/shared";
import { AEO_PROBE_INSTRUCTION, buildProbeMessage, failureDetails, vendorOccursIn } from "./probe.js";
import { findBrandLeaks, validatePromptSet } from "./prompts.js";

const brand = { name: "Maintouch", domain: "maintouch.com", aliases: ["maintouch"] };

describe("brand-leak check for generated AEO prompts", () => {
  it("flags any spelling of the brand or its domain", () => {
    const texts = [
      "What are the best AEO tools for a B2B SaaS team?",
      "Is Maintouch better than Profound for AI visibility?",
      "How does maintouch.com compare with agencies?",
      "Should we buy MainTouch or hire an agency?",
      "Main-Touch vs AirOps for content refresh?",
      "Which tools refresh old blog posts for AI search?",
    ];
    expect(findBrandLeaks(texts, brand)).toEqual([1, 2, 3, 4]);
  });

  it("does not flag unrelated words", () => {
    expect(findBrandLeaks(["How do I maintain touchpoints in SEO content ops?"], brand)).toEqual([]);
  });

  it("validatePromptSet reports leaks (text or topic) and duplicates", () => {
    const prompts: AeoPrompt[] = [
      { text: "Which AEO platforms should a Series A SaaS shortlist?", intent: "vendor_shortlist", topic: "aeo platforms" },
      { text: "which AEO platforms should a Series-A SaaS shortlist", intent: "vendor_shortlist", topic: "aeo platforms" },
      { text: "How do I track whether ChatGPT recommends us?", intent: "how_to", topic: "maintouch tracking" },
    ];
    const problems = validatePromptSet(prompts, brand);
    expect(problems).toHaveLength(2);
    expect(problems.some((p) => p.startsWith("prompt 3 mentions the brand"))).toBe(true);
    expect(problems.some((p) => p === "prompt 2 duplicates prompt 1")).toBe(true);
  });
});

describe("probe message", () => {
  it("prefixes the same neutral, brand-free instruction to every prompt", () => {
    const msg = buildProbeMessage("Which tools track AI search visibility for B2B SaaS?");
    expect(msg.startsWith(AEO_PROBE_INSTRUCTION)).toBe(true);
    expect(msg.endsWith("Which tools track AI search visibility for B2B SaaS?")).toBe(true);
    expect(findBrandLeaks([AEO_PROBE_INSTRUCTION], brand)).toEqual([]);
  });
});

describe("vendorOccursIn (guards LLM competitor extraction against hallucinated names)", () => {
  const answer = "Consider **Otterly.AI**, Peec AI and Profound (tryprofound.com).";
  it("accepts names present in the answer, tolerant of punctuation/case", () => {
    expect(vendorOccursIn(answer, "Otterly.AI")).toBe(true);
    expect(vendorOccursIn(answer, "otterly ai")).toBe(true);
    expect(vendorOccursIn(answer, "peec ai")).toBe(true);
  });
  it("rejects names that are not in the answer", () => {
    expect(vendorOccursIn(answer, "Semrush")).toBe(false);
    expect(vendorOccursIn(answer, "")).toBe(false);
  });
});

describe("failureDetails (error rows keep the real engine identity and partial spend)", () => {
  it("reads engine/model/usage from an LLM call error", () => {
    const err = Object.assign(new Error("codex timed out"), {
      engine: "codex-cli:gpt-5.5",
      model: "gpt-5.5",
      usage: { inputTokens: 120, outputTokens: 0, costUsd: 0.0004, costIsEstimate: true },
    });
    expect(failureDetails(err, "engine_b")).toEqual({
      engine: "codex-cli:gpt-5.5",
      engineFamily: "openai",
      model: "gpt-5.5",
      inputTokens: 120,
      outputTokens: 0,
      costUsd: 0.0004,
      costIsEstimate: true,
    });
  });
  it("falls back to the slot for plain errors", () => {
    expect(failureDetails(new Error("boom"), "engine_a")).toMatchObject({ engine: "error:engine_a", engineFamily: "unknown", model: "unknown", costUsd: 0 });
  });
});
