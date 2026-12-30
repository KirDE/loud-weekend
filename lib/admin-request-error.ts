const statusByCode = {
  invalid_json: 400,
  forbidden: 403,
  not_found: 404,
  already_decided: 409,
  catalogue_conflict: 409,
  concurrent_change: 409,
  other_date_first: 409,
  pause_proposal_conflict: 409,
  revision_conflict: 409,
  invalid_values: 422,
} as const;

/** A refused admin request. Its message is sent to the browser, so it must not quote another error. */
export class AdminRequestError extends Error {
  readonly code: keyof typeof statusByCode;
  readonly status: number;
  constructor(code: keyof typeof statusByCode, message: string) {
    super(message);
    this.code = code;
    this.status = statusByCode[code];
  }
}

export const invalidValues = (message: string) => new AdminRequestError("invalid_values", message);
export const catalogueConflict = (message: string) =>
  new AdminRequestError("catalogue_conflict", message);

// Only throw for a stale canonical precondition, before any publication writes.
// An approval closes the change as a conflict; after any other refusal the change stays pending.
export class CanonicalReviewConflict extends AdminRequestError {
  constructor(message: string) {
    super("catalogue_conflict", message);
  }
}
