/**
 * Notices when the LegalWork desktop app (which serves the task pane and its
 * API) stops answering, and when it is back.
 *
 * Every same-origin request goes through `fetch`. A network failure (the
 * app quit, so the connection is refused) triggers one probe; if the probe
 * fails too, the server counts as unreachable: reads wait instead of failing
 * in a loop, writes fail at once, and a probe runs every few seconds until
 * the server answers again. Then the waiting reads continue on their own.
 */

export const SERVER_PROBE_PATH = "/word-addin/bootstrap";
export const SERVER_PROBE_INTERVAL_MS = 2_500;

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type ServerReachability = {
  fetch: Fetch;
  reachable: () => boolean;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
};

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof URL) return input.href;
  return typeof input === "string" ? input : input.url;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  return (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
}

function requestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined {
  return init?.signal ?? (typeof input === "object" && "signal" in input ? input.signal : undefined);
}

export function createServerReachability(options: {
  fetch: Fetch;
  origin: string;
  intervalMs?: number;
}): ServerReachability {
  const native = options.fetch;
  const intervalMs = options.intervalMs ?? SERVER_PROBE_INTERVAL_MS;
  let reachable = true;
  let disposed = false;
  let probing: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  let waiters: Array<() => void> = [];

  const sameOrigin = (input: RequestInfo | URL) => {
    try {
      return new URL(requestUrl(input), options.origin).origin === options.origin;
    } catch {
      return false;
    }
  };

  const setReachable = (next: boolean) => {
    if (next === reachable) return;
    reachable = next;
    if (next) {
      const ready = waiters;
      waiters = [];
      for (const resume of ready) resume();
    }
    for (const listener of listeners) listener();
  };

  const probe = () => {
    probing ??= native(`${options.origin}${SERVER_PROBE_PATH}`, { cache: "no-store" })
      .then((response) => response.ok, () => false)
      .finally(() => { probing = null; });
    return probing;
  };

  const scheduleProbe = () => {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void probe().then((ok) => {
        if (ok) setReachable(true);
        else scheduleProbe();
      });
    }, intervalMs);
  };

  const suspect = () => {
    if (!reachable || probing) return;
    void probe().then((ok) => {
      if (ok || disposed) return;
      setReachable(false);
      scheduleProbe();
    });
  };

  const waitForServer = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const resume = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiters = waiters.filter((waiter) => waiter !== resume);
        reject(signal?.reason);
      };
      waiters.push(resume);
      signal?.addEventListener("abort", abort, { once: true });
    });

  const wrapped: Fetch = async (input, init) => {
    if (!sameOrigin(input)) return native(input, init);
    if (!reachable) {
      const method = requestMethod(input, init);
      if (method !== "GET" && method !== "HEAD") throw new TypeError("LegalWork is not running");
      await waitForServer(requestSignal(input, init));
    }
    try {
      return await native(input, init);
    } catch (error) {
      // fetch reports a refused or dropped connection as a TypeError; an
      // abort is a DOMException and says nothing about the server.
      if (error instanceof TypeError) suspect();
      throw error;
    }
  };

  return {
    fetch: wrapped,
    reachable: () => reachable,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      listeners.clear();
    },
  };
}
