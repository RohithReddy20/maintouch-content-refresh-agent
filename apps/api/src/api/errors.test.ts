import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApiError, toErrorBody } from "./errors.js";
import { reviewWarnings } from "./gate.js";

class ReviewError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

class RunLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunLockError";
  }
}

class GuardViolationError extends Error {
  constructor(readonly violations: string[]) {
    super(`refresh guards violated: ${violations.join("; ")}`);
    this.name = "GuardViolationError";
  }
}

class PublishRequestError extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "PublishRequestError";
  }
}

describe("toErrorBody", () => {
  it("renders ApiError with its status, code and details", () => {
    const { status, body } = toErrorBody(new ApiError(404, "not_found", "page x not found", { id: "x" }));
    expect(status).toBe(404);
    expect(body).toEqual({ error: { code: "not_found", message: "page x not found", details: { id: "x" } } });
  });

  it("maps ZodError to 400 validation_error with issue paths", () => {
    const res = z.object({ a: z.number() }).safeParse({ a: "nope" });
    const { status, body } = toErrorBody(res.error);
    expect(status).toBe(400);
    expect(body.error.code).toBe("validation_error");
    expect(body.error.details).toEqual([expect.objectContaining({ path: "a" })]);
  });

  it("passes through typed service errors that carry a status", () => {
    const { status, body } = toErrorBody(new ReviewError("edited hunk breaks invariants", 422, { report: { passed: false } }));
    expect(status).toBe(422);
    expect(body.error).toEqual({ code: "review_error", message: "edited hunk breaks invariants", details: { report: { passed: false } } });
  });

  it("maps state-machine conflicts to 409", () => {
    const { status, body } = toErrorBody(new RunLockError("page already has an active run"));
    expect(status).toBe(409);
    expect(body.error.code).toBe("run_lock_error");
  });

  it("maps refresh guard violations to 422 with the violations", () => {
    const { status, body } = toErrorBody(new GuardViolationError(["page is locked (pricing)"]));
    expect(status).toBe(422);
    expect(body.error).toMatchObject({ code: "guard_violation_error", details: { violations: ["page is locked (pricing)"] } });
  });

  it("surfaces publish-request problems as details", () => {
    const { status, body } = toErrorBody(new PublishRequestError(422, "not publishable", ["no approved or edited hunks"]));
    expect(status).toBe(422);
    expect(body.error).toEqual({
      code: "publish_request_error",
      message: "not publishable",
      details: { problems: ["no approved or edited hunks"] },
    });
  });

  it("hides unknown errors behind a generic 500", () => {
    const err = new Error("relation \"secret_table\" does not exist");
    const { status, body } = toErrorBody(err);
    expect(status).toBe(500);
    expect(body).toEqual({ error: { code: "internal_error", message: "internal server error" } });
    expect(JSON.stringify(body)).not.toContain("secret_table");
    expect(toErrorBody("a string").status).toBe(500);
  });
});

describe("reviewWarnings (non-blocking gate signals)", () => {
  it("flags judge revise and needs_review claims without blocking", () => {
    expect(reviewWarnings(["verified"], "accept")).toEqual([]);
    expect(reviewWarnings(["needs_review", "needs_review", "ungrounded"], "revise")).toEqual(["judge_revise", "needs_review_claims:2"]);
  });
});
