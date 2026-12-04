/**
 * Tiny Zod validation helpers for route params, query strings and JSON bodies. Failures throw `ApiError(400)`
 * with the Zod issues as details, which the app's error handler renders uniformly.
 */
import type { Context } from "hono";
import { z } from "zod";
import { ApiError, zodIssues } from "./errors.js";

function parseOr400<S extends z.ZodType>(schema: S, input: unknown, where: string): z.output<S> {
  const res = schema.safeParse(input);
  if (!res.success) {
    throw new ApiError(400, "validation_error", `invalid ${where}`, zodIssues(res.error.issues));
  }
  return res.data;
}

export function parseParams<S extends z.ZodType>(c: Context, schema: S): z.output<S> {
  return parseOr400(schema, c.req.param(), "path parameters");
}

export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.output<S> {
  return parseOr400(schema, c.req.query(), "query parameters");
}

export async function parseJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const text = await c.req.text();
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_json", "request body is not valid JSON");
    }
  }
  return parseOr400(schema, body, "request body");
}

/* ------------------------------------------------------------------ */
/* Reusable schema pieces                                              */
/* ------------------------------------------------------------------ */

/** Any 8-4-4-4-12 hex id (what Postgres `uuid` accepts). */
export const uuid = z.guid();

export const WsParams = z.object({ ws: uuid });
export const RunParams = z.object({ runId: uuid });

/** `?flag=true|false|1|0` → boolean. */
export const queryBool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

/** Comma-separated list of enum values (`?state=a,b`). */
export function csvEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z
    .string()
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(values)).min(1));
}

export function pagination(defaultLimit = 50, maxLimit = 200) {
  return {
    limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
    offset: z.coerce.number().int().min(0).default(0),
  };
}
