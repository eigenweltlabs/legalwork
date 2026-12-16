import { getReactQueryClient } from "../infra/query-client";
import { syncBackOfficeCache } from "../infra/reset-back-office-cache";
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { SyncPoke } from "@legalwork/types/sync-events";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";

/**
 * The window's line to its server's sync events (app-sync-events.ts on the
 * server): an event says that projects or tasks changed on this computer,
 * and whatever shows them re-reads. While the line is open (`live`), what it
 * covers is not polled; while it is not (still connecting, or a server
 * without sync events), the polling goes on as before.
 */
export const useSyncEventsLive = create<{ live: boolean; metadata: boolean; baseUrl: string | null; connection: string | null }>(() => ({ live: false, metadata: false, baseUrl: null, connection: null }));

let liveClient: LegalworkServerClient | null = null;
/** The client of the window's open line, for requests that belong to it (live-subscriptions.ts). */
export function syncEventsClient(): LegalworkServerClient | null {
  return liveClient;
}

const listeners = new Set<(poke: SyncPoke) => void>();

/** Hear every sync event while the line is open; returns the unsubscribe. */
export function onSyncPoke(listener: (poke: SyncPoke) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * How a screen re-reads what an event says changed: at once while the window
 * is shown; while it is hidden (minimised) the data is only marked stale, and
 * React Query reads it once when the window is shown again.
 */
export function refetchWhileShown(): "active" | "none" {
  return typeof document !== "undefined" && document.visibilityState === "hidden" ? "none" : "active";
}

const RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      window.clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Keep the line open while the window shows this server. Mounted once per
 * window. A new client for the same server (the route state makes one on
 * every refresh) keeps the line; a reconnect uses the newest.
 */
export function useSyncEvents(client: LegalworkServerClient | null): void {
  const latest = useRef(client);
  latest.current = client;
  liveClient = client;
  const baseUrl = client?.baseUrl ?? null;
  useEffect(() => {
    if (baseUrl === null) return;
    const stop = new AbortController();
    void (async () => {
      let backoff = RETRY_MS;
      while (!stop.signal.aborted) {
        let heard = false;
        try {
          await latest.current?.syncEvents((poke) => {
            heard = true;
            // The first event of every connection: from here on nothing is missed.
            if (poke.resync) useSyncEventsLive.setState({ live: true, metadata: poke.metadata === true, baseUrl, connection: poke.connection ?? null });
            void syncBackOfficeCache(getReactQueryClient(), baseUrl, poke);
            const roots = [
              ...(poke.projects || poke.tasks || poke.policy || poke.hub || poke.sessions || poke.approvals || poke.reload || poke.resync ? ["calendar"] : []),
              ...(poke.reviews || poke.resync ? ["project-reviews"] : []),
              ...(poke.projectNotes || poke.projects || poke.resync ? ["project-notes"] : []),
              ...(poke.projects || poke.resync ? ["main-assistant-profile"] : []),
              ...(poke.policy || poke.backOffice || poke.resync ? ["time-tracking-profile"] : []),
              ...(poke.hub || poke.policy || poke.resync ? ["storage-roots"] : []),
              ...(poke.suggestions || poke.resync ? ["wiki-suggestion", "wiki-suggestions", "wiki-contributions"] : []),
              ...(poke.views || poke.resync ? ["ui-view", "ui-views"] : []),
              ...(poke.queues || poke.resync ? ["session-message-queue"] : []),
              ...(poke.sessions || poke.resync ? ["scheduled-tasks", "scheduled-task", "workday-active-chats"] : []),
              ...(poke.sandbox || poke.policy || poke.reload || poke.resync ? ["sandbox-default", "session-sandbox"] : []),
              ...(poke.reload || poke.hub || poke.resync ? ["settings"] : []),
              // The app registry (apps and previews), and what the firm shares as apps.
              ...(poke.apps || poke.resync ? ["apps"] : []),
              ...(poke.apps || poke.hub || poke.resync ? ["apps-firm", "apps-secrets"] : []),
            ];
            for (const root of roots) void getReactQueryClient().invalidateQueries({ queryKey: [root] });
            for (const listener of listeners) listener(poke);
          }, stop.signal);
        } catch {
          // Dropped, or a server without sync events: polled meanwhile, and tried again.
        }
        if (stop.signal.aborted) return;
        useSyncEventsLive.setState({ live: false, metadata: false, baseUrl: null, connection: null });
        backoff = heard ? RETRY_MS : Math.min(backoff * 2, MAX_RETRY_MS);
        await sleep(backoff, stop.signal);
      }
    })();
    return () => {
      stop.abort();
      useSyncEventsLive.setState({ live: false, metadata: false, baseUrl: null, connection: null });
    };
  }, [baseUrl]);
}
