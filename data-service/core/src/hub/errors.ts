// Errors, burst limiter and response helper of the hub-style APIs (plain-text
// errors). Shared by the control plane and the data service.

export class HubAuthError extends Error {
  constructor(
    public status: 401 | 403 | 404 | 429,
    message: string,
  ) {
    super(message);
    this.name = "HubAuthError";
  }
}

const rateWindows = new Map<string, { startedAt: number; count: number }>();
const RATE_WINDOW_MS = 60_000;
const RATE_LIMITS = { read: 120, write: 30, secret: 60 } as const;

/** Per-instance burst control; durable org quotas provide the storage backstop. */
export function enforceHubRateLimit(
  caller: { orgId: string; userId: string },
  operation: keyof typeof RATE_LIMITS,
): void {
  const now = Date.now();
  const key = `${caller.orgId}:${caller.userId}:${operation}`;
  const current = rateWindows.get(key);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) {
    rateWindows.set(key, { startedAt: now, count: 1 });
    return;
  }
  current.count += 1;
  if (current.count > RATE_LIMITS[operation]) {
    throw new HubAuthError(429, "hub request rate exceeded; retry shortly");
  }
  if (rateWindows.size > 10_000) {
    for (const [entryKey, entry] of rateWindows) {
      if (now - entry.startedAt >= RATE_WINDOW_MS) rateWindows.delete(entryKey);
    }
  }
}

export function hubErrorResponse(err: unknown): Response {
  if (err instanceof HubAuthError) return new Response(err.message, { status: err.status });
  throw err;
}
