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

export async function fetchAnswerWithin(url: string, init: RequestInit, ms: number): Promise<Response> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(`No answer from the platform within ${ms / 1000} s`, "TimeoutError")), ms);
  try {
    return await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal });
  } finally {
    clearTimeout(timer);
  }
}
