import { retryAfterMs } from "./retry-after.js";

/**
 * Platform calls must not wait for the operating system to give up. On a
 * network that drops packets silently (captive portal, stuck VPN) a request
 * without its own deadline holds its socket for minutes.
 *
 * The deadline covers connecting, sending the request body and the platform's
 * answer (status and headers). Reading a long download afterwards may take longer.
 */
export const PLATFORM_ANSWER_MS = 30_000;
/** A request with a body includes its upload; the same allowance as sync uploads. */
export const PLATFORM_UPLOAD_ANSWER_MS = 120_000;

/** After a 429 that names no time: the firm's limits count per minute. */
const BUSY_MS = 60_000;
const BUSY_MAX_MS = 5 * 60_000;
const busyUntil = new Map<string, number>();
const originOf = (url: string) => URL.parse(url)?.origin ?? url;

/**
 * The platform at this address answered 429: background work leaves it alone
 * for the time it named (`Retry-After`), or a minute.
 */
export function notePlatformBusy(url: string, retryAfter?: string | null): void {
  const origin = originOf(url);
  const until = Date.now() + Math.min(retryAfterMs(retryAfter) ?? BUSY_MS, BUSY_MAX_MS);
  busyUntil.set(origin, Math.max(busyUntil.get(origin) ?? 0, until));
}

/** How long background work still leaves the platform at this address alone; 0: it may ask. */
export function platformBusyMs(url: string): number {
  return Math.max(0, (busyUntil.get(originOf(url)) ?? 0) - Date.now());
}

const answerListeners = new Set<(url: string) => void>();

/**
 * Called with the URL of every platform request that got an answer (any HTTP
 * status): the network is up. The token refresh uses it to stop waiting
 * after an outage (`eigenwelt-refresh.ts`).
 */
export function onPlatformAnswer(listener: (url: string) => void): () => void {
  answerListeners.add(listener);
  return () => { answerListeners.delete(listener); };
}

export function notePlatformAnswer(url: string): void {
  for (const listener of answerListeners) {
    try { listener(url); } catch { /* a listener never breaks the call that answered */ }
  }
}

export async function fetchAnswerWithin(url: string, init: RequestInit, ms: number): Promise<Response> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(`No answer from the platform within ${ms / 1000} s`, "TimeoutError")), ms);
  try {
    const response = await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal });
    notePlatformAnswer(url);
    if (response.status === 429) notePlatformBusy(url, response.headers.get("retry-after"));
    return response;
  } finally {
    clearTimeout(timer);
  }
}
