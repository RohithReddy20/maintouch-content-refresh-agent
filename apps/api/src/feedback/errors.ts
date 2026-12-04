/**
 * Errors raised by the review / rule workflow. `status` maps 1:1 to the HTTP status the API returns:
 * 400 invalid input (e.g. reject without a reason), 404 unknown run/hunk/rule, 409 state conflict (run not
 * awaiting approval, rule already decided), 422 an edit that breaks a deterministic invariant (details = report).
 */
export type ReviewErrorStatus = 400 | 404 | 409 | 422;

export class ReviewError extends Error {
  override name = "ReviewError";
  constructor(
    readonly status: ReviewErrorStatus,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
