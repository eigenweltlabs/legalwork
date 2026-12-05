import { useEffect, useRef } from "react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { RouteWorkspace } from "./route-workspaces";
import { workspaceServerId } from "@/app/lib/workspace-endpoint";
import { startRequestPolling } from "@/app/lib/request-poller";
import { onSyncPoke, useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { useSessionInboxStore } from "../domains/session/sidebar/session-inbox-store";
import type { SessionInboxEntry } from "@legalwork/types/scheduled-tasks";
import { useSessionActivityStore } from "../domains/session/status/session-activity-store";

export function reconcileInboxActivity(sessions: SessionInboxEntry[]) {
  // One store update per answer: with many chats, one update per session ran
  // every subscriber once per session and froze the window for seconds.
  useSessionActivityStore.getState().setRunStatuses(sessions.flatMap(entry => (
    entry.status && entry.status !== "unknown" ? [{ workspaceId: entry.workspaceId, sessionId: entry.sessionId, status: entry.status }] : []
  )));
}

type ListedSession = { id: string; time?: { updated?: number; created?: number } };

export function inboxNeedsRefresh(entries: SessionInboxEntry[], listed: ListedSession[]) {
  const ids = new Set(listed.map(session => session.id));
  // Older chats outside the sidebar's page do not cause perpetual reloads.
  const oldest = listed.length >= 200 ? Math.min(...listed.map(session => session.time?.updated ?? session.time?.created ?? 0)) : 0;
  return entries.some(entry => !ids.has(entry.sessionId) && entry.updatedAt >= oldest);
}

/** The inbox lists every chat of every project, so it names each project whose chats changed: only those lists are reloaded. */
export function inboxReloadTargets(workspaces: RouteWorkspace[], sessions: SessionInboxEntry[], changed: Set<string>, listed: Record<string, ListedSession[]>) {
  const byWorkspace = new Map<string, SessionInboxEntry[]>();
  for (const entry of sessions) {
    const group = byWorkspace.get(entry.workspaceId);
    if (group) group.push(entry);
    else byWorkspace.set(entry.workspaceId, [entry]);
  }
  return workspaces.filter(workspace => {
    const id = workspaceServerId(workspace);
    return changed.has(id) || inboxNeedsRefresh(byWorkspace.get(id) ?? [], listed[workspace.id] ?? []);
  });
}

/** Metadata reconciliation covers background chats, reconnects and replies received while closed. */
export function useSessionInbox(client: LegalworkServerClient | null, workspaces: RouteWorkspace[], listed: Record<string, ListedSession[]>, reload: (workspaces: RouteWorkspace[]) => Promise<unknown>) {
  const latest = useRef({ client, workspaces, listed, reload });
  latest.current = { client, workspaces, listed, reload };
  const workspaceKey = workspaces.map(workspace => workspace.id).join("|");
  useEffect(() => {
    if (!client) return;
    // The lists were just loaded with the route: the first full reload is due one interval later.
    let lastFullRefresh = Date.now();
    let previous: SessionInboxEntry[] = [];
    const poller = startRequestPolling(async signal => {
      const { sessions } = await latest.current.client!.sessionInbox(signal);
      if (signal.aborted) return;
      reconcileInboxActivity(sessions);
      const changed = new Set(useSessionInboxStore.getState().receive(sessions));
      const ids = new Set(sessions.map(entry => entry.sessionId));
      // Archive/deletion is a change too, so unchanged projects no longer need
      // full list downloads every thirty seconds to discover removed chats.
      for (const entry of previous) if (!ids.has(entry.sessionId)) changed.add(entry.workspaceId);
      previous = sessions;
      // Only projects whose chats changed are reloaded (inboxReloadTargets). As a safety net every
      // project's list is reloaded now and then to catch what the inbox cannot show; while the
      // server announces chat changes that is every 30 minutes, otherwise every 5.
      const fullRefresh = Date.now() - lastFullRefresh >= (useSyncEventsLive.getState().live ? 30 : 5) * 60_000;
      const targets = fullRefresh ? latest.current.workspaces : inboxReloadTargets(latest.current.workspaces, sessions, changed, latest.current.listed);
      if (fullRefresh) lastFullRefresh = Date.now();
      if (targets.length) await latest.current.reload(targets);
    // The server announces every chat run change ("sessions"); while that line is live a slow
    // reconcile covers what it cannot see (another device's chats arriving through sync).
    }, { intervalMs: () => useSyncEventsLive.getState().live ? 5 * 60_000 : 5000, pauseWhenHidden: false, pauseTimerWhenHidden: true });
    const unsubscribe = onSyncPoke(poke => { if (poke.sessions || poke.resync) poller.wake(); });
    const wake = () => poller.wake();
    window.addEventListener("focus", wake);
    return () => { poller.stop(); unsubscribe(); window.removeEventListener("focus", wake); };
  }, [client?.baseUrl, workspaceKey]);
  useEffect(() => {
    const syncRead = (event: StorageEvent) => { if (event.key === "legalwork.react.sessionInbox") void useSessionInboxStore.persist.rehydrate(); };
    window.addEventListener("storage", syncRead);
    return () => window.removeEventListener("storage", syncRead);
  }, []);
}
