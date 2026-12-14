// The error envelope (`{code, message}`), JSON helpers and burst limiter of
// the firm-data and intake APIs. Shared by the control plane and the data
// service, so it imports nothing from either.

/** The wire error codes of the contract. Nothing else may reach a caller. */
export type IntakeErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "duplicate"
  | "conflict"
  | "too_large"
  | "rate_limited"
  | "not_entitled"
  // A record query's cursor from another query, reader or model version (record-query.ts).
  | "back_office_query_cursor"
  // The firm's policy (org-policy/service.ts) keeps members from sharing projects.
  | "org_policy_sharing_disabled"
  // A LegalWork too old for what the firm serves now (the old task sync once tasks are records).
  | "update_required"
  // Another system the firm's server calls (back-office/external.ts): it failed (with `reason`), or no longer has a record.
  | "external_unreachable"
  // The firm's server calls no other system where it runs (the host allows none).
  | "firm_runner_off"
  | "gone";

export type IntakeErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 426 | 429 | 502;

export class IntakeError extends Error {
  constructor(
    public status: IntakeErrorStatus,
    public code: IntakeErrorCode,
    message: string,
    /** Extra fields for the envelope, e.g. which upload chunks are missing. */
    public details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "IntakeError";
  }
}

/** No-store on every intake response: none of it is cacheable, all of it is a
 *  firm's client correspondence. */
export const NO_STORE = {
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
} as const;

/** The contract's error envelope. Every non-2xx an intake route emits is this. */
export function intakeError(
  status: IntakeErrorStatus,
  code: IntakeErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): Response {
  return Response.json({ ...details, code, message }, { status, headers: NO_STORE });
}

/**
 * Terminal `catch` for an intake route: turns our own typed failures into the
 * envelope and rethrows everything else, so a bug still surfaces as a 500 with
 * a stack trace instead of being laundered into a tidy 400.
 */
export function intakeErrorResponse(err: unknown): Response {
  if (err instanceof IntakeError) return intakeError(err.status, err.code, err.message, err.details);
  throw err;
}

export function intakeJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

// --- Per-instance burst control ---------------------------------------------
// The same shape as hub-auth's limiter and with the same caveat: this bounds a
// runaway client on ONE instance. The durable quotas that actually bound a
// firm's inbox are counted out of intake_submissions (see the ingest routes).

const rateWindows = new Map<string, { startedAt: number; count: number }>();
const RATE_WINDOW_MS = 60_000;
// `transfer` is the project document sync: a first sync of an Akte is one
// request per file and chunk, far more than a person's writes. `batch` is its
// second version (…/sync/plan and …/sync/commit): one request carries up to
// 500 files, so 120 a minute only stops a runaway loop.
const RATE_LIMITS = { read: 120, write: 30, ingest: 60, transfer: 1200, batch: 120 } as const;

export function enforceIntakeRateLimit(
  scope: string,
  operation: keyof typeof RATE_LIMITS,
): void {
  const now = Date.now();
  const key = `${scope}:${operation}`;
  const current = rateWindows.get(key);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) {
    rateWindows.set(key, { startedAt: now, count: 1 });
    return;
  }
  current.count += 1;
  if (current.count > RATE_LIMITS[operation]) {
    throw new IntakeError(429, "rate_limited", "intake request rate exceeded; retry shortly");
  }
  if (rateWindows.size > 10_000) {
    for (const [entryKey, entry] of rateWindows) {
      if (now - entry.startedAt >= RATE_WINDOW_MS) rateWindows.delete(entryKey);
    }
  }
}

/** Test seam: the limiter is process-global, so a test that exercises it must
 *  be able to start from a clean slate. */
export function resetIntakeRateLimits(): void {
  rateWindows.clear();
}
