import { IntakeError } from "../http/errors.ts";
/**
 * A calendar the API cannot take. The wire code stays one of the contract's
 * (`too_large`, `invalid_request`); which check failed travels as `reason`,
 * e.g. `calendar_expansion_limit`, and a 422 stays a 422.
 */
export class ApiError extends IntakeError {
  constructor(status: 400 | 413 | 422, reason: string, message: string, details: Record<string, unknown> = {}) {
    super(status, status === 413 ? "too_large" : "invalid_request", message, { ...details, reason });
  }
}
