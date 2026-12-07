import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client";
import { isInternalSession } from "./native-shared-values.js";
import { backgroundWork } from "./background-work/scheduler.js";

/** Chat turns the user can see hold heavy background work back (background-work/scheduler.ts). */
function observeTurn(event: OpenCodeEvent) {
  if (!event.type.startsWith("session.") || !("data" in event) || typeof event.data !== "object" || event.data === null) return;
  const data = event.data;
  const sessionID = "sessionID" in data && typeof data.sessionID === "string" ? data.sessionID : undefined;
  const status = "status" in data && typeof data.status === "object" && data.status !== null && "type" in data.status
    && typeof data.status.type === "string" ? data.status.type : undefined;
  backgroundWork().noteEngineEvent({ type: event.type, sessionID, status });
}

/** A comment line every so often tells the window the stream is alive while nothing happens (its watchdog gives up after 30 s). */
export const NATIVE_EVENT_PING_MS = 15_000;

type Options = {
  /** The client whose event stream is read; a shared one lets every window use one engine subscription. */
  events?: OpenCodeClient;
  pingMs?: number;
};

/** Native events contain project data. Stream only authorized locations while
 * preserving global catalog invalidations and the complete event payload.
 * `rescope` hands over a function that forgets every visibility decision; it
 * is called when projects or the policy change, so the stream stays open and
 * the next events are checked again. */
export function scopedNativeEvents(client: OpenCodeClient, allowed: (directory: string) => Promise<boolean>, signal: AbortSignal, rescope?: (reset: () => void) => () => void, options: Options = {}) {
  const controller = new AbortController();
  let unsubscribe: (() => void) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  const combined = AbortSignal.any([signal, controller.signal]);
  const sessions = new Map<string, boolean>();
  const locations = new Map<string, Promise<boolean>>();
  const reset = () => { sessions.clear(); locations.clear(); };
  const locationAllowed = (directory: string) => {
    const found = locations.get(directory);
    if (found) return found;
    const result = allowed(directory);
    locations.set(directory, result);
    return result;
  };
  const sessionAllowed = async (id: string) => {
    if (sessions.has(id)) return sessions.get(id) === true;
    const session = await client.session.get({ sessionID: id }).catch(() => null);
    const result = session && !isInternalSession(session) ? await locationAllowed(session.location.directory) : false;
    sessions.set(id, result);
    return result;
  };
  const visible = async (event: OpenCodeEvent) => {
    if ("data" in event && typeof event.data === "object" && event.data !== null) {
      if (isInternalSession(event.data)) {
        if ("id" in event.data && typeof event.data.id === "string") sessions.set(event.data.id, false);
        return false;
      }
      if ("sessionID" in event.data && typeof event.data.sessionID === "string" && !await sessionAllowed(event.data.sessionID)) return false;
    }
    if (event.location) return locationAllowed(event.location.directory);
    if ("data" in event && typeof event.data === "object" && event.data !== null) {
      if ("location" in event.data && typeof event.data.location === "object" && event.data.location !== null && "directory" in event.data.location && typeof event.data.location.directory === "string") return locationAllowed(event.data.location.directory);
      if ("sessionID" in event.data && typeof event.data.sessionID === "string") return sessionAllowed(event.data.sessionID);
    }
    // Unscoped plugin/session/project payloads are not inherently public.
    return /^(?:server\.|credential\.|integration\.|model\.|models-dev\.|provider\.|config\.)/.test(event.type);
  };
  const encoder = new TextEncoder();
  const iterator = (options.events ?? client).event.subscribe({ signal: combined })[Symbol.asyncIterator]();
  const stop = () => { unsubscribe?.(); unsubscribe = undefined; clearInterval(ping); };
  return new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      unsubscribe = rescope?.(reset);
      ping = setInterval(() => {
        if (combined.aborted) return;
        try { stream.enqueue(encoder.encode(": ping\n\n")); } catch { clearInterval(ping); }
      }, options.pingMs ?? NATIVE_EVENT_PING_MS);
      ping.unref?.();
    },
    async pull(stream) {
      try {
        while (!combined.aborted) {
          const item = await iterator.next();
          if (item.done) break;
          if (await visible(item.value)) {
            observeTurn(item.value);
            stream.enqueue(encoder.encode(`data: ${JSON.stringify(item.value)}\n\n`));
            return;
          }
        }
        stop();
        stream.close();
      } catch (error) {
        stop();
        if (!combined.aborted) stream.error(error);
        else { try { stream.close(); } catch {} }
      }
    },
    async cancel() { stop(); controller.abort(); await iterator.return?.(); },
  }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
}
