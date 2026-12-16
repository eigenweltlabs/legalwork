/**
 * The main process's own line to the local server's sync events (GET /sync/events),
 * for main-process features that show server state (the mini bar's stopwatch).
 * Reconnects with growing pauses; `onLive(false)` while it is down so the caller
 * can fall back to reading on a timer.
 */

const RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/** Feed SSE text as it comes; hands on each event's parsed data object. */
export function sseParser(onData) {
  let buffer = "";
  return (text) => {
    buffer += text.replace(/\r\n?/g, "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
      if (!data.length) continue;
      try {
        const value = JSON.parse(data.join("\n"));
        if (value && typeof value === "object") onData(value);
      } catch { /* not an event */ }
    }
  };
}

/**
 * @param {() => Promise<{ running?: boolean, baseUrl?: string, ownerToken?: string, clientToken?: string, hostToken?: string } | null | undefined>} serverInfo
 * @param {(poke: Record<string, unknown>) => void} onPoke
 * @param {{ onLive?: (live: boolean) => void, fetch?: typeof fetch, sleep?: (ms: number, signal: AbortSignal) => Promise<void> }} [options]
 * @returns {() => void} stop
 */
export function listenServerSyncEvents(serverInfo, onPoke, options = {}) {
  const stop = new AbortController();
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }));
  void (async () => {
    let backoff = RETRY_MS;
    while (!stop.signal.aborted) {
      let heard = false;
      try {
        const info = await serverInfo();
        if (info?.running && info.baseUrl && (info.ownerToken || info.clientToken)) {
          const response = await request(`${info.baseUrl}/sync/events`, {
            headers: { Accept: "text/event-stream", Authorization: `Bearer ${info.ownerToken || info.clientToken}`,
              ...(info.hostToken ? { "X-LegalWork-Host-Token": info.hostToken } : {}) },
            signal: stop.signal, redirect: "error",
          });
          if (response.ok && response.body) {
            const decoder = new TextDecoder();
            const feed = sseParser((poke) => {
              if (poke.resync) { heard = true; options.onLive?.(true); }
              onPoke(poke);
            });
            const reader = response.body.getReader();
            for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) feed(decoder.decode(chunk.value, { stream: true }));
          }
        }
      } catch { /* Server restarting or stopped: try again. */ }
      if (stop.signal.aborted) return;
      options.onLive?.(false);
      backoff = heard ? RETRY_MS : Math.min(backoff * 2, MAX_RETRY_MS);
      await sleep(backoff, stop.signal);
    }
  })();
  return () => stop.abort();
}
