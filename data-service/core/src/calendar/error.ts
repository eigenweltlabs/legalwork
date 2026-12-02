import { IntakeError } from "../http/errors.ts";
export class ApiError extends IntakeError {
  constructor(status: number, _code: string, message: string, details: Record<string, unknown> = {}) {
    super(status === 413 ? 413 : 400, status === 413 ? "too_large" : "invalid_request", message, details);
  }
}
