import { z, type ZodType } from "zod";

export class JsonExtractError extends Error {
  override readonly name = "JsonExtractError";
}

type ParseAttempt = { ok: true; value: unknown } | { ok: false };

function tryParseContainer(text: string): ParseAttempt {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Index of the bracket closing the object/array that opens at `start`, or -1 when unbalanced.
 * Only JSON double-quoted strings are tracked, so braces inside string values are ignored.
 */
function findBalancedEnd(text: string, start: number, budget: { steps: number }): number {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length && budget.steps > 0; i++) {
    budget.steps--;
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (closers.length > 1024) return -1;
    if (ch === '"') inString = true;
    else if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if (ch === "}" || ch === "]") {
      if (closers.pop() !== ch) return -1;
      if (closers.length === 0) return i;
    }
  }
  return -1;
}

/** First balanced, parseable top-level JSON object/array embedded anywhere in `text`. */
function scanForJson(text: string): ParseAttempt {
  // A truncated model response may have many unmatched opens. Limit repeated scans while still
  // allowing one full-size valid embedded value. Whole responses and standalone fences parse first.
  const budget = { steps: text.length + Math.min(4 * text.length + 4096, 1024 * 1024) };
  for (let i = 0; i < text.length && budget.steps > 0; i++) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = findBalancedEnd(text, i, budget);
    if (end === -1) continue;
    const parsed = tryParseContainer(text.slice(i, end + 1));
    if (parsed.ok) return parsed;
  }
  return { ok: false };
}

/**
 * Extract the JSON object/array from an LLM response: the whole text, else the contents of ``` fences,
 * else the first balanced `{...}` / `[...]` that parses. Throws JsonExtractError when none is found.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new JsonExtractError("response was empty; expected a JSON object");

  const whole = tryParseContainer(trimmed);
  if (whole.ok) return whole.value;

  for (const match of trimmed.matchAll(/```[^\n`]*\n?([\s\S]*?)```/g)) {
    const body = (match[1] ?? "").trim();
    const fenced = tryParseContainer(body);
    if (fenced.ok) return fenced.value;
    const inner = scanForJson(body);
    if (inner.ok) return inner.value;
  }

  const scanned = scanForJson(trimmed);
  if (scanned.ok) return scanned.value;

  throw new JsonExtractError(`no JSON object or array found in response: ${excerpt(trimmed, 200)}`);
}

/** JSON Schema for prompts (and CLI schema instructions), describing what the model must produce. */
export function zodToPromptSchema(schema: ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any", reused: "inline" }) as Record<
    string,
    unknown
  >;
  const { $schema: _dialect, ...rest } = json;
  return rest;
}

export function formatZodError(error: z.ZodError): string {
  return excerpt(z.prettifyError(error), 4000, false);
}

export type StructuredParse<T> = { ok: true; data: T } | { ok: false; error: string };

/** extractJson + Zod validation; never throws. */
export function parseStructuredText<T>(text: string, schema: ZodType<T>): StructuredParse<T> {
  let value: unknown;
  try {
    const trimmed = text.trim();
    const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    try {
      // Scalar and union schemas can validly produce a number, string, boolean or null.
      value = JSON.parse(fence?.[1] ?? trimmed);
    } catch {
      value = extractJson(text);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const result = schema.safeParse(value);
  return result.success ? { ok: true, data: result.data } : { ok: false, error: formatZodError(result.error) };
}

function topLevelNoun(schema: ZodType): string {
  try {
    const type = zodToPromptSchema(schema).type;
    return type === "array" ? "JSON array" : type === "object" ? "JSON object" : "JSON value";
  } catch {
    return "JSON value";
  }
}

/** Instruction appended to a prompt when the provider has no native structured-output mode. */
export function structuredOutputInstruction(schemaName: string, schema: ZodType): string {
  const noun = topLevelNoun(schema);
  return [
    `Respond with only a ${noun} that conforms to the JSON Schema below (schema name: ${schemaName}).`,
    "Do not include prose, explanations, or markdown code fences before or after it.",
    "",
    `<json_schema name="${schemaName}">`,
    JSON.stringify(zodToPromptSchema(schema), null, 2),
    "</json_schema>",
  ].join("\n");
}

/**
 * Follow-up asking the model to fix output that failed validation. `previousOutput` is quoted for
 * single-turn transports (the CLI); multi-turn transports already carry it as the assistant turn.
 */
export function repairInstruction(schemaName: string, error: string, previousOutput?: string): string {
  const parts = [`Your previous response failed validation against the ${schemaName} schema.`];
  if (previousOutput !== undefined) {
    parts.push("", "<previous_response>", excerpt(previousOutput, 12_000, false), "</previous_response>");
  }
  parts.push(
    "",
    "<validation_error>",
    error,
    "</validation_error>",
    "",
    `Respond again with only the corrected JSON for ${schemaName}: no prose, no code fences.`,
  );
  return parts.join("\n");
}

export function excerpt(text: string, max = 500, collapse = true): string {
  const s = collapse ? text.replace(/\s+/g, " ").trim() : text.trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
