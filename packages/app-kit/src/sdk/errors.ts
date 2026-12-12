import type { AppErrorCode, AppRecord } from "../types";

const CODES: readonly AppErrorCode[] = ["scope", "forbidden", "not_found", "conflict", "invalid", "dry_run", "unavailable", "secret_missing", "bad_request", "unknown"];

export function appErrorCode(value: unknown): AppErrorCode {
  return CODES.find((code) => code === value) ?? "unknown";
}

/** What db calls throw. */
export class AppError extends Error {
  code: AppErrorCode;
  details?: unknown;
  constructor(code: AppErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Thrown by update() when the same fields changed elsewhere since the app read them. */
export class ConflictError extends AppError {
  current: AppRecord;
  fields: string[];
  constructor(message: string, current: AppRecord, fields: string[], details?: unknown) {
    super("conflict", message, details);
    this.name = "ConflictError";
    this.current = current;
    this.fields = fields;
  }
}

/** Anything thrown, as the AppError hooks hand to an app. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError("unknown", error instanceof Error ? error.message : String(error));
}
