import { randomUUID } from "node:crypto";
import { syncScopeFlag, type SyncPoke, type SyncScope } from "./sync-events.js";

import type { ServerConfig } from "./types.js";

/**
 * What the app windows hear about sync on this computer: each keeps one
 * server-sent event stream open to this server (GET /sync/events). An event
 * says only that projects, tasks or the firm's policy changed here (a sync round brought or
 * sent something, a reminder came due, another window or an agent changed a
 * task, a file appeared in a folder a window lists); the window re-reads what it shows. The first event on every
 * connection is a resync, so what happened before, or while it was not
 * connected, is not missed. While the stream is open, the app does not poll
 * what it covers.
 *
 * An announcement may name the one thing that changed (a scope: which chat,
 * which watched folder, which wiki); the window then re-reads only that.
 * Every event carries a revision that grows with each announcement, and the
 * resync event names the stream (`connection`), so a window can ask for
 * watches that end when its stream ends (live-subscriptions.ts).
 */

type Change = "backOffice" | "projects" | "projectNotes" | "tasks" | "policy" | "hub" | "sessions" | "approvals" | "groups" | "reload" | "reviews" | "suggestions" | "sandbox" | "views" | "queues" | "engine" | "files" | "wiki" | "reminders" | "stopwatch" | "apps";

/** Changes close together go as one event: a round that brought ten notes reloads once. */
const COALESCE_MS = 250;
/** Keeps a quiet stream from being closed as idle. */
const PING_MS = 25_000;
/** More distinct things than this in one batch are sent as "anything of the kind". */
const MAX_SCOPES = 50;

type Listener = (change: Change, scope?: SyncScope) => void;
const listeners = new Map<string, Set<Listener>>();
const revisions = new Map<string, number>();
const closedListeners = new Set<(connection: string) => void>();
const openConnections = new Set<string>();

function keyOf(config: ServerConfig): string {
  return process.env.LEGALWORK_RUNTIME_DB?.trim() || config.configPath?.trim() || "default";
}

/**
 * Projects, tasks or the policy changed on this computer: every open window
 * hears it. `scope` names the one thing that changed, when it is known.
 */
export function announceSyncChange(config: ServerConfig, change: Change, scope?: SyncScope): void {
  const key = keyOf(config);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  for (const listener of listeners.get(key) ?? []) listener(change, scope);
}

/** Whether the window stream with this id is still open. */
export function isSyncStreamOpen(connection: string): boolean {
  return openConnections.has(connection);
}

/** Hear when a window's stream ends (its id is the `connection` of its resync event). */
export function onSyncStreamClosed(listener: (connection: string) => void): () => void {
  closedListeners.add(listener);
  return () => { closedListeners.delete(listener); };
}

/** Internal listeners may re-check a scoped native stream when visibility changes. */
export function onSyncChange(config: ServerConfig, listener: Listener) {
  const key = keyOf(config);
  const own = listeners.get(key) ?? new Set();
  own.add(listener); listeners.set(key, own);
  return () => { own.delete(listener); if (!own.size) listeners.delete(key); };
}

/** One window's stream, open until the window closes it or the server stops. */
export function syncEventStream(config: ServerConfig, signal: AbortSignal): Response {
  const key = keyOf(config);
  const encoder = new TextEncoder();
  const connection = randomUUID();
  let stop = (_closed?: boolean) => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      let pending: SyncPoke = {};
      let scoped = new Map<string, SyncScope>();
      // Flags announced at least once without a scope in this batch: their scopes are dropped.
      let unscoped = new Set<string>();
      let flush: ReturnType<typeof setTimeout> | null = null;
      const write = (text: string) => {
        if (open) controller.enqueue(encoder.encode(text));
      };
      const send = (poke: SyncPoke) => write(`data: ${JSON.stringify({ ...poke, rev: revisions.get(key) ?? 0 })}\n\n`);
      const listener: Listener = (change, scope) => {
        pending[change] = true;
        if (scope && syncScopeFlag[scope.kind] === change) scoped.set(JSON.stringify(scope), scope);
        else unscoped.add(change);
        flush ??= setTimeout(() => {
          flush = null;
          const scopes = [...scoped.values()].filter(item => !unscoped.has(syncScopeFlag[item.kind]));
          const counts = new Map<string, number>();
          for (const item of scopes) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
          const kept = scopes.filter(item => (counts.get(item.kind) ?? 0) <= MAX_SCOPES);
          send(kept.length ? { ...pending, scopes: kept } : pending);
          pending = {};
          scoped = new Map();
          unscoped = new Set();
        }, COALESCE_MS);
      };
      const own = listeners.get(key) ?? new Set();
      own.add(listener);
      listeners.set(key, own);
      openConnections.add(connection);
      const ping = setInterval(() => write(": ping\n\n"), PING_MS);
      ping.unref?.();
      stop = (closed = false) => {
        if (!open) return;
        open = false;
        own.delete(listener);
        clearInterval(ping);
        if (flush) clearTimeout(flush);
        openConnections.delete(connection);
        for (const closedListener of closedListeners) closedListener(connection);
        // A stream the window cancelled is closed already.
        if (!closed) controller.close();
      };
      signal.addEventListener("abort", () => stop(), { once: true });
      if (signal.aborted) stop();
      send({ resync: true, metadata: true, connection });
    },
    cancel() {
      stop(true);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
