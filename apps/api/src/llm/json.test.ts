import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  JsonExtractError,
  extractJson,
  parseStructuredText,
  repairInstruction,
  structuredOutputInstruction,
  zodToPromptSchema,
} from "./json.js";

describe("extractJson", () => {
  it("parses a bare object and a bare array", () => {
    expect(extractJson('{"ok":true}')).toEqual({ ok: true });
    expect(extractJson("  [1, 2, 3]\n")).toEqual([1, 2, 3]);
  });

  it("strips ```json fences", () => {
    expect(extractJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });

  it("strips unlabeled fences with prose around them", () => {
    const text = 'Here you go:\n```\n{"a": {"b": [1, 2]}}\n```\nLet me know if you need more.';
    expect(extractJson(text)).toEqual({ a: { b: [1, 2] } });
  });

  it("finds JSON surrounded by prose without fences", () => {
    expect(extractJson('Sure! The result is {"score": 4, "notes": "fine"}. Hope that helps.')).toEqual({
      score: 4,
      notes: "fine",
    });
  });

  it("ignores braces and brackets inside string values", () => {
    const text = 'Output: {"snippet": "use {curly} and [square] and } stray", "n": 1} trailing }';
    expect(extractJson(text)).toEqual({ snippet: "use {curly} and [square] and } stray", n: 1 });
  });

  it("handles escaped quotes inside strings", () => {
    const text = 'x {"q": "she said \\"hi {there}\\"", "k": [{"z": "]"}]} y';
    expect(extractJson(text)).toEqual({ q: 'she said "hi {there}"', k: [{ z: "]" }] });
  });

  it("skips an earlier non-JSON bracket span and returns the first parseable one", () => {
    expect(extractJson('As noted [see below] the answer is {"answer": 42}')).toEqual({ answer: 42 });
  });

  it("handles a truncated nested model response and still accepts a large valid result inside prose", () => {
    const partial = '{"section":'.repeat(8_000);
    expect(() => extractJson(partial)).toThrow(JsonExtractError);
    const value = { text: "あ".repeat(64_000), refs: [{ id: 1 }] };
    expect(extractJson("Result follows. " + JSON.stringify(value) + " End.")).toEqual(value);
  });

  it("returns the first top-level object when several are present", () => {
    expect(extractJson('{"first": 1} and then {"second": 2}')).toEqual({ first: 1 });
  });

  it("throws JsonExtractError when no JSON is present", () => {
    expect(() => extractJson("I cannot comply with that request.")).toThrow(JsonExtractError);
    expect(() => extractJson("   ")).toThrow(JsonExtractError);
    expect(() => extractJson("42")).toThrow(JsonExtractError);
    expect(() => extractJson('{"unterminated": ')).toThrow(JsonExtractError);
  });
});

describe("parseStructuredText", () => {
  const schema = z.object({ title: z.string().min(3), tags: z.array(z.string()) });

  it("validates extracted JSON", () => {
    const r = parseStructuredText('```json\n{"title":"Hello","tags":["a"]}\n```', schema);
    expect(r).toEqual({ ok: true, data: { title: "Hello", tags: ["a"] } });
  });

  it("reports Zod issues with paths", () => {
    const r = parseStructuredText('{"title":"Hi","tags":"nope"}', schema);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("title");
      expect(r.error).toContain("tags");
    }
  });

  it("reports extraction failure as an error string", () => {
    const r = parseStructuredText("no json here", schema);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no JSON object/);
  });
});

describe("prompt schema helpers", () => {
  const schema = z.object({ answer: z.string(), confidence: z.number().default(0.5) });

  it("produces a JSON Schema without the $schema dialect key", () => {
    const js = zodToPromptSchema(schema);
    expect(js.$schema).toBeUndefined();
    expect(js.type).toBe("object");
    expect(js.properties).toHaveProperty("answer");
    // io: "input" → defaulted fields are optional for the model
    expect(js.required).toEqual(["answer"]);
  });

  it("instructs a JSON object for object schemas and a JSON array for array schemas", () => {
    const obj = structuredOutputInstruction("Answer", schema);
    expect(obj).toContain("Respond with only a JSON object");
    expect(obj).toContain('<json_schema name="Answer">');
    expect(structuredOutputInstruction("List", z.array(z.string()))).toContain("Respond with only a JSON array");
  });

  it("quotes the validation error and (optionally) the previous output in repair prompts", () => {
    const withPrev = repairInstruction("Answer", "✖ Invalid input → at answer", '{"answer": 1}');
    expect(withPrev).toContain("<validation_error>\n✖ Invalid input → at answer\n</validation_error>");
    expect(withPrev).toContain('<previous_response>\n{"answer": 1}\n</previous_response>');
    expect(repairInstruction("Answer", "bad")).not.toContain("<previous_response>");
  });
});
