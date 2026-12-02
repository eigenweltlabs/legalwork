import { isInternalSession } from "@legalwork/types/session-visibility";
// The session route's data + navigation core: workspace/session loading
// (refreshRouteState + background session fetch), endpoint and opencode
// client resolution, URL-derived selection, redirects (fallback workspace,
// last-session restore, welcome), desktop local-server reconnect,
// and the route inspector slice. Extracted from
// session-route.tsx as the final step of its decomposition; the route keeps
// composition, handlers, and JSX.
import { createCoalescedRefresh } from "./coalesced-refresh";
import { isProjectRemoving, retainRemovingProjects, useProjectRemoving } from "@/app/lib/project-removal-state";
import { usePanelTabStore } from "../domains/session/panel/panel-tab-store";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useStore } from "zustand";
import { createLocalReconnectRecovery } from "./local-reconnect-recovery";

import { publishInspectorSlice, recordInspectorEvent } from "@/app/lib/app-inspector";
import {
  resolveWorkspaceListSelectedId,
  workspaceBootstrap,
  type LegalworkServerInfo,
  type WorkspaceList,
} from "@/app/lib/desktop";
import { createClient } from "@/app/lib/opencode";
import { createLegalworkServerClient, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import {
  resolveWorkspaceEndpoint,
  type ResolvedWorkspaceEndpoint,
} from "@/app/lib/workspace-endpoint";
import type { WorkspaceConnectionState } from "@/app/types";
import { normalizeDirectoryPath } from "@/app/utils";
import { t } from "@/i18n";
import { getDisplaySessionTitle } from "@/app/lib/session-title";
import { useLocal } from "@/react-app/kernel/local-provider";
import { useBootState } from "./boot-state";
import { whenEngineReady } from "./engine-readiness";
import { buildStartupSnapshot, readStartupSnapshot, takeStartupIntent, writeStartupSnapshot } from "./startup-snapshot";
import { useSessionManagementStore } from "../domains/session/sidebar/session-management-store";
import { ensureDesktopLocalLegalworkConnection } from "./desktop-local-legalwork";
import { resolveLegalworkConnection } from "./legalwork-connection";
import {
  describeRouteError,
  isTransientStartupError,
  mapDesktopWorkspace,
  preferLoadedSession,
  mergeRouteWorkspaces,
  orderRouteWorkspaces,
  resolveRouteWorkspaceId,
  upsertRuntimeSession,
  type RouteSession,
  type RouteWorkspace,
} from "./route-workspaces";
import {
  readActiveWorkspaceId,
  readLastSessionFor,
  readWorkspaceOrderIds,
  writeActiveWorkspaceId,
  writeWorkspaceOrderIds,
} from "./session-memory";
import { isSessionIndexRoute, legacySessionRoute, wikiWorkspaceRoute, workspaceSessionRoute } from "./workspace-routes";
import { loadFirstThenFew } from "./load-first-then-few";
import { useSessionListDemand, wantedSessionListIds } from "./session-list-demand";
import { useSessionInboxStore } from "../domains/session/sidebar/session-inbox-store";
import { workspaceServerId } from "@/app/lib/workspace-endpoint";


const BACKGROUND_SESSION_LOADS = 4;
export type UseWorkspaceRouteStateInput = {
  pageWorkspace?: RouteWorkspace | null;
  /** Invoked when the legalwork-server settings-changed event fires (the route bumps its settings version). */
  onServerSettingsChanged: () => void;
  /** Receives the local legalwork-server host info discovered during refresh. */
  onHostInfo: (info: LegalworkServerInfo | null) => void;
};

export function useWorkspaceRouteState(input: UseWorkspaceRouteStateInput) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const globalWikiRoute = pathname === "/wikis" || pathname.startsWith("/wikis/");
  const local = useLocal();
  const params = useParams<{ workspaceId?: string; sessionId?: string }>();
  const routeWorkspaceId = params.workspaceId?.trim() || "";
  const selectedSessionId = params.sessionId?.trim() || null;
  const navigateToWorkspaceSession = useCallback((workspaceId: string, sessionId?: string | null, options?: { replace?: boolean }) => {
    const id = workspaceId.trim();
    if (!id) {
      navigate(legacySessionRoute(sessionId), options);
      return;
    }
    const wiki = workspacesRef.current.some(workspace => workspace.id === id && workspace.preset === "wiki");
    navigate(wiki ? wikiWorkspaceRoute(id, sessionId) : workspaceSessionRoute(id, sessionId), options);
  }, [navigate]);

  const { markRouteReady: markBootRouteReady } = useBootState();
  const [loading, setLoading] = useState(true);
  const [client, setClient] = useState<LegalworkServerClient | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [hostToken, setHostToken] = useState("");
  const [workspaces, setWorkspaces] = useState<RouteWorkspace[]>([]);
  const [hasLoadedServerWorkspaces, setHasLoadedServerWorkspaces] = useState(false);
  const hasLoadedServerWorkspacesRef = useRef(false);
  const [workspaceOrderIds, setWorkspaceOrderIds] = useState<string[]>(() => readWorkspaceOrderIds());
  const [sessionsByWorkspaceId, setSessionsByWorkspaceId] = useState<Record<string, RouteSession[]>>({});
  const [errorsByWorkspaceId, setErrorsByWorkspaceId] = useState<Record<string, string | null>>({});
  const [workspaceConnectionOverrides, setWorkspaceConnectionOverrides] = useState<Record<string, WorkspaceConnectionState>>({});
  const [routeError, setRouteError] = useState<string | null>(null);
  const refreshConnectionError = useRef<string | null>(null);
  const [legacySelectedWorkspaceId, setLegacySelectedWorkspaceId] = useState<string>(() => readActiveWorkspaceId() ?? "");
  // An explicit route may point at a wiki just created on the server. Never
  // borrow another workspace's tabs, connection or agent directory while loading it.
  const selectedWorkspaceId = routeWorkspaceId || input.pageWorkspace?.id || (hasLoadedServerWorkspaces
    ? resolveRouteWorkspaceId(workspaces, [legacySelectedWorkspaceId])
    : legacySelectedWorkspaceId);
  const selectedWorkspaceRemoving = useProjectRemoving(selectedWorkspaceId);
  const selectedWorkspace = useMemo(
    () => (input.pageWorkspace?.id === selectedWorkspaceId ? input.pageWorkspace : undefined) ?? workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? (selectedWorkspaceId ? null : workspaces[0] ?? null),
    [selectedWorkspaceId, workspaces, input.pageWorkspace],
  );
  const pinnedIds = useStore(useSessionManagementStore, state => state.pinnedIds);
  // Keep the startup snapshot (last saved Home and sidebar) current. Only live
  // data is saved; a project whose chats were not loaded keeps its saved chats.
  useEffect(() => {
    if (!isDesktopRuntime() || !hasLoadedServerWorkspaces) return;
    const timer = window.setTimeout(() => {
      const previous = readStartupSnapshot();
      const sessions = Object.fromEntries(workspaces.map(workspace => [workspace.id,
        liveSessionWorkspaceIdsRef.current.has(workspace.id) ? sessionsByWorkspaceId[workspace.id] ?? []
          : (previous?.projects.find(project => project.id === workspace.id)?.chats ?? []).map(chat => ({ id: chat.id, title: chat.title, time: { updated: chat.updated } }))]));
      writeStartupSnapshot(buildStartupSnapshot({
        // Wikis are not listed with the projects in the sidebar, so the saved view leaves them out too.
        workspaces: workspaces.filter(workspace => workspace.preset !== "wiki")
          .map(workspace => ({ id: workspace.id, name: workspace.displayName?.trim() || workspace.name?.trim() || "", wiki: false })),
        sessionsByWorkspaceId: sessions,
        selectedWorkspaceId: selectedWorkspaceId || null,
        pinnedIds: new Set(pinnedIds),
        displayTitle: title => getDisplaySessionTitle(title),
        labels: { pinned: t("sidebar.pinned_sessions"), projects: t("projects.plural"), recent: t("sidebar.recent_sessions"),
          status: t("startup.last_saved_state"), projectFallback: t("session.workspace_fallback"), navigation: t("sidebar.main_navigation"),
          opensWhenReady: t("startup.opens_when_ready"), opening: t("startup.opening_project", { name: "{name}" }) },
      }));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [hasLoadedServerWorkspaces, workspaces, sessionsByWorkspaceId, selectedWorkspaceId, pinnedIds]);
  // Workspace-scoped API calls (sessions, events, activate, opencode/*) must
  // hit the worker that owns the workspace, not the user's local server. The
  // single source of truth for that routing is `resolveWorkspaceEndpoint`.
  //
  // We read the latest local server's baseUrl/token through a ref so the
  // `endpointForWorkspace` callback stays permanently stable. Otherwise it
  // would change on every `setBaseUrl`/`setToken`, which used to cascade up
  // through `loadWorkspaceSessionsInBackground` and `refreshRouteState` and
  // produce a tight render-refresh-setWorkspaces loop.
  const localServerRef = useRef<{ baseUrl: string; token: string; hostToken: string }>({ baseUrl: "", token: "", hostToken: "" });
  useEffect(() => {
    localServerRef.current = { baseUrl, token, hostToken };
  }, [baseUrl, token, hostToken]);
  const endpointForWorkspace = useCallback(
    (workspace: RouteWorkspace | null | undefined): ResolvedWorkspaceEndpoint | null =>
      resolveWorkspaceEndpoint(workspace, localServerRef.current),
    [],
  );
  const routeSelectionRef = useRef({ routeWorkspaceId, selectedSessionId });
  routeSelectionRef.current = { routeWorkspaceId, selectedSessionId };
  const callbacksRef = useRef(input);
  callbacksRef.current = input;
  const clientConnectionRef = useRef<{ key: string; client: LegalworkServerClient } | null>(null);
  const workspacesRef = useRef<RouteWorkspace[]>([]);
  const workspaceOrderIdsRef = useRef(workspaceOrderIds);
  // Remember the first-seen order too, so desktop/server refreshes cannot
  // reshuffle projects before the user has ever dragged one. New projects go first.
  useEffect(() => {
    const knownIds = new Set(workspaceOrderIdsRef.current);
    const addedIds = workspaces.map((workspace) => workspace.id).filter((id) => !knownIds.has(id));
    if (addedIds.length === 0) return;
    const nextOrder = [...addedIds, ...workspaceOrderIdsRef.current];
    workspaceOrderIdsRef.current = nextOrder;
    setWorkspaceOrderIds(nextOrder);
    writeWorkspaceOrderIds(nextOrder);
  }, [workspaces]);
  const sessionsByWorkspaceIdRef = useRef<Record<string, RouteSession[]>>({});
  // Lists actually fetched; the map above also holds empty placeholders.
  const loadedSessionListIdsRef = useRef(new Set<string>());
  const wantedSessionLists = useCallback((selectedId: string) => wantedSessionListIds({
    workspaces: workspacesRef.current, serverId: workspaceServerId, selectedWorkspaceId: selectedId,
    shown: useSessionListDemand.getState().shown, entries: useSessionInboxStore.getState().entries,
    pinnedSessionIds: useSessionManagementStore.getState().pinnedIds,
  }), []);
  const pendingCreatedSessionIdsRef = useRef<Record<string, Record<string, number>>>({});
  const startupRetryTimerRef = useRef<number | null>(null);
  const [retryingWorkspaceIds, setRetryingWorkspaceIds] = useState<string[]>([]);
  const launchActivatedWorkspaceIdsRef = useRef(new Set<string>());
  const reconnectAttemptedWorkspaceIdRef = useRef("");
  const backgroundSessionLoadInFlight = useRef<Map<string, number>>(new Map());
  // Projects whose chat list came from the engine in this run (for the startup snapshot).
  const liveSessionWorkspaceIdsRef = useRef(new Set<string>());
  const rememberPendingCreatedSession = useCallback((workspaceId: string, sessionId: string) => {
    const id = sessionId.trim();
    if (!workspaceId || !id) return;
    pendingCreatedSessionIdsRef.current[workspaceId] = {
      ...(pendingCreatedSessionIdsRef.current[workspaceId] ?? {}),
      [id]: Date.now(),
    };
  }, []);
  const removedSessionIdsRef = useRef(new Set<string>());
  const loadedSessionRef = useRef<{ workspaceId: string; session: RouteSession } | null>(null);
  useEffect(() => {
    const loaded = loadedSessionRef.current;
    if (loaded?.workspaceId !== selectedWorkspaceId || loaded?.session.id !== selectedSessionId) {
      loadedSessionRef.current = null;
    }
  }, [selectedWorkspaceId, selectedSessionId]);
  const handleRuntimeSessionLoaded = useCallback((session: RouteSession) => {
    if (isInternalSession(session)) return;
    const workspace = workspacesRef.current.find(item => item.id === selectedWorkspaceId);
    if (!workspace || session.id !== selectedSessionId || removedSessionIdsRef.current.has(session.id)) return;
    if (normalizeDirectoryPath(session.directory) !== normalizeDirectoryPath(workspace.path ?? "")) return;
    loadedSessionRef.current = { workspaceId: selectedWorkspaceId, session };
    setSessionsByWorkspaceId(current => {
      const list = current[selectedWorkspaceId] ?? [];
      const existing = list.find(item => item.id === session.id);
      if (existing && (existing.time.updated > session.time.updated || JSON.stringify(existing) === JSON.stringify(session))) return current;
      const next = { ...current, [selectedWorkspaceId]: [session, ...list.filter(item => item.id !== session.id)] };
      sessionsByWorkspaceIdRef.current = next;
      return next;
    });
  }, [selectedWorkspaceId, selectedSessionId]);
  const mergeFetchedSessionsWithPending = useCallback((workspaceId: string, fetched: RouteSession[], current: RouteSession[]) => {
    fetched = fetched.filter(session => !isInternalSession(session) && !removedSessionIdsRef.current.has(session.id));
    // Preserve newer runtime fields only for sessions still listed by the server.
    const loaded = loadedSessionRef.current?.workspaceId === workspaceId ? loadedSessionRef.current.session : null;
    fetched = preferLoadedSession(fetched, loaded);
    const pending = pendingCreatedSessionIdsRef.current[workspaceId];
    if (!pending) return fetched;

    const now = Date.now();
    const fetchedIds = new Set(fetched.flatMap((session) => session?.id ? [String(session.id)] : []));
    const pendingIds = Object.keys(pending);

    for (const id of pendingIds) {
      if (fetchedIds.has(id)) {
        delete pending[id];
      }
    }

    const preserved = current.filter((session) => {
      const id = String(session?.id ?? "");
      if (!id || fetchedIds.has(id) || removedSessionIdsRef.current.has(id)) return false;
      const createdAt = pending[id];
      if (typeof createdAt !== "number") return false;
      if (now - createdAt > 30_000) {
        delete pending[id];
        return false;
      }
      return true;
    });

    if (Object.keys(pending).length === 0) {
      delete pendingCreatedSessionIdsRef.current[workspaceId];
    }

    return preserved.length > 0 ? [...preserved, ...fetched] : fetched;
  }, []);
  const forgetSession = useCallback((workspaceId: string, sessionId: string) => {
    removedSessionIdsRef.current.add(sessionId);
    delete pendingCreatedSessionIdsRef.current[workspaceId]?.[sessionId];
    if (loadedSessionRef.current?.session.id === sessionId) loadedSessionRef.current = null;
    setSessionsByWorkspaceId(current => {
      const next = { ...current, [workspaceId]: (current[workspaceId] ?? []).filter(item => item.id !== sessionId) };
      sessionsByWorkspaceIdRef.current = next;
      return next;
    });
  }, []);
  const loadWorkspaceSessionsInBackground = useCallback(
    async (workspaces: RouteWorkspace[]) => {
      const MAX_ATTEMPTS = 6;
      const backoffMs = (attempt: number) => Math.min(500 * Math.pow(2, attempt), 4_000);

      // The first project is the one on screen. The others load a few at a
      // time so hundreds of projects do not queue in front of it on the server.
      const warmupRetry = workspaces.length <= BACKGROUND_SESSION_LOADS;
      const fetchOnce = async (workspace: RouteWorkspace, attempt: number): Promise<void> => {
        if (isProjectRemoving(workspace.id) || !workspacesRef.current.some(item => item.id === workspace.id)) return;
        const endpoint = endpointForWorkspace(workspace);
        if (!endpoint) return;
        const startedAt = backgroundSessionLoadInFlight.current.get(workspace.id) ?? 0;
        if (startedAt) return;
        const requestStartedAt = Date.now();
        backgroundSessionLoadInFlight.current.set(workspace.id, requestStartedAt);
        const isCurrentRequest = () => {
          const current = workspacesRef.current.find(item => item.id === workspace.id);
          const currentEndpoint = endpointForWorkspace(current);
          return Boolean(!isProjectRemoving(workspace.id) && current && currentEndpoint?.baseUrl === endpoint.baseUrl && currentEndpoint?.token === endpoint.token
            && backgroundSessionLoadInFlight.current.get(workspace.id) === requestStartedAt);
        };
        try {
          const response = await endpoint.client.listSessions(endpoint.workspaceId, { limit: 200 });
          if (!isCurrentRequest()) return;
          loadedSessionListIdsRef.current.add(workspace.id);
          const fetchedItems = response.items ?? [];
          const workspaceRoot = normalizeDirectoryPath(workspace.path ?? "");
          const items = workspaceRoot
            ? fetchedItems.filter((session) =>
                normalizeDirectoryPath(session?.directory ?? "") === workspaceRoot,
              )
            : fetchedItems;
          liveSessionWorkspaceIdsRef.current.add(workspace.id);
          setSessionsByWorkspaceId((current) => {
            const nextItems = mergeFetchedSessionsWithPending(workspace.id, items, current[workspace.id] ?? []);
            const next = { ...current, [workspace.id]: nextItems };
            sessionsByWorkspaceIdRef.current = next;
            return next;
          });
          setErrorsByWorkspaceId((current) => ({ ...current, [workspace.id]: null }));
          setWorkspaceConnectionOverrides((current) => {
            if (current[workspace.id]?.status !== "error") return current;
            const next = { ...current };
            delete next[workspace.id];
            return next;
          });
          setRetryingWorkspaceIds((current) =>
            current.includes(workspace.id) ? current.filter((id) => id !== workspace.id) : current,
          );
          // When a workspace returns zero sessions during the initial batch
          // load, OpenCode may still be warming up its index.  Schedule a
          // single delayed retry so the sidebar doesn't stay permanently
          // empty while the managed engine finishes starting.
          if (items.length === 0 && attempt === 0 && warmupRetry) {
            window.setTimeout(() => {
              if (backgroundSessionLoadInFlight.current.get(workspace.id)) return;
              backgroundSessionLoadInFlight.current.delete(workspace.id);
              void fetchOnce(workspace, 1);
            }, 3_000);
          }
        } catch (error) {
          if (!isCurrentRequest()) return;
          const message = error instanceof Error ? error.message : t("app.unknown_error");
          // The first cold call to OpenCode's /session endpoint often hits
          // the 12s server timeout while the daemon finishes warming up
          // its index. Retry silently with backoff until we get a response
          // or run out of attempts — the sidebar keeps its "loading" state
          // in the meantime instead of flashing "error" next to the
          // workspace name.
          if (attempt + 1 < MAX_ATTEMPTS && isTransientStartupError(message)) {
            if (backgroundSessionLoadInFlight.current.get(workspace.id) === requestStartedAt) {
              backgroundSessionLoadInFlight.current.delete(workspace.id);
            }
            await new Promise((r) => window.setTimeout(r, backoffMs(attempt)));
            await fetchOnce(workspace, attempt + 1);
            return;
          }
          // Keep the affected project's final error visible, including
          // disconnected cloud folders, so users can see how to recover.
          setErrorsByWorkspaceId((current) => ({ ...current, [workspace.id]: message }));
          setRetryingWorkspaceIds((current) =>
            current.includes(workspace.id) ? current.filter((id) => id !== workspace.id) : current,
          );
        } finally {
          if (backgroundSessionLoadInFlight.current.get(workspace.id) === requestStartedAt) {
            backgroundSessionLoadInFlight.current.delete(workspace.id);
          }
        }
      };

      // Chat lists come from the engine: while it starts, wait instead of
      // spending the retries (the sidebar shows each project as loading).
      await whenEngineReady();
      await loadFirstThenFew(workspaces, BACKGROUND_SESSION_LOADS, workspace => fetchOnce(workspace, 0));
    },
    [endpointForWorkspace, mergeFetchedSessionsWithPending],
  );

  const refreshOnce = useCallback(async (isCurrent: () => boolean) => {
    if (!hasLoadedServerWorkspacesRef.current) setLoading(true);
    setRouteError(null);
    let desktopList: WorkspaceList | null = null;
    let desktopWorkspaces = workspacesRef.current;
    try {
      if (isDesktopRuntime()) {
        try {
          desktopList = await workspaceBootstrap() as WorkspaceList;
          desktopWorkspaces = (desktopList.workspaces ?? []).map(mapDesktopWorkspace);
          if (desktopList.warnings?.length) setRouteError(desktopList.warnings.join("\n"));
        } catch (error) {
          const message = describeRouteError(error);
          console.error("[session-route] workspaceBootstrap failed", error);
          recordInspectorEvent("route.workspace_bootstrap.error", {
            route: "session",
            message,
            preservedWorkspaceCount: workspacesRef.current.length,
          });
          desktopWorkspaces = workspacesRef.current;
        }
      }

      const { normalizedBaseUrl, resolvedToken, resolvedHostToken, hostInfo } = await resolveLegalworkConnection();
      if (!isCurrent()) return;
      callbacksRef.current.onHostInfo(hostInfo);
      if (!normalizedBaseUrl || !resolvedToken) {
        refreshConnectionError.current = t("session.reconnect_failed");
        hasLoadedServerWorkspacesRef.current = false;
        setHasLoadedServerWorkspaces(false);
        // Keep `localServerRef` in lockstep with the disconnected state.
        // Otherwise a previously-cached baseUrl/token would still resolve a
        // (now invalid) endpoint for any callback that consults the ref.
        localServerRef.current = { baseUrl: "", token: "", hostToken: "" };
        setClient(null);
        setBaseUrl("");
        setToken("");
        setHostToken("");
        const orderedDesktopWorkspaces = orderRouteWorkspaces(desktopWorkspaces, workspaceOrderIdsRef.current);
        workspacesRef.current = orderedDesktopWorkspaces;
        setWorkspaces(orderedDesktopWorkspaces);
        sessionsByWorkspaceIdRef.current = {};
        setSessionsByWorkspaceId({});
        setErrorsByWorkspaceId({});
        setLegacySelectedWorkspaceId(resolveWorkspaceListSelectedId(desktopList) || orderedDesktopWorkspaces[0]?.id || "");
        return;
      }

      // Update the local-server ref synchronously, BEFORE we kick off any
      // workspace-scoped requests below. `endpointForWorkspace` reads from
      // this ref synchronously; the `useEffect` that mirrors `[baseUrl,
      // token]` into the ref doesn't run until after the next React commit,
      // which is too late for the `activateWorkspace` and
      // `loadWorkspaceSessionsInBackground` calls that fire later in this
      // function. Stale ref => `resolveWorkspaceEndpoint` returns null for
      // local workspaces => sidebar gets stuck in "loading" forever.
      localServerRef.current = { baseUrl: normalizedBaseUrl, token: resolvedToken, hostToken: resolvedHostToken };

      const connectionKey = JSON.stringify([normalizedBaseUrl, resolvedToken, resolvedHostToken]);
      const legalworkClient = clientConnectionRef.current?.key === connectionKey
        ? clientConnectionRef.current.client : createLegalworkServerClient({
        baseUrl: normalizedBaseUrl,
        token: resolvedToken,
        hostToken: resolvedHostToken || undefined,
      });
      clientConnectionRef.current = { key: connectionKey, client: legalworkClient };
      const list = await legalworkClient.listWorkspaces();
      if (!isCurrent()) return;
      refreshConnectionError.current = null;
      // Restore saved dashboard tabs to the current desktop port before
      // exposing the new client. Only server-confirmed local owners can move.
      if (isDesktopRuntime()) usePanelTabStore.getState().reconnectLocalTabs(normalizedBaseUrl, [], list.items.map(workspace => workspace.id));
      const { routeWorkspaceId, selectedSessionId } = routeSelectionRef.current;
      hasLoadedServerWorkspacesRef.current = true;
      setHasLoadedServerWorkspaces(true);
      const warnings = [...(desktopList?.warnings ?? []), ...(list.warnings ?? [])];
      if (warnings.length) setRouteError([...new Set(warnings)].join("\n"));
      const nextWorkspaces = orderRouteWorkspaces(
        retainRemovingProjects(normalizedBaseUrl, mergeRouteWorkspaces(list.items, desktopWorkspaces), workspacesRef.current),
        workspaceOrderIdsRef.current,
      );

      // Preserve any sessions we already have cached so switching routes
      // doesn't erase the sidebar while we refetch.
      const alreadyLoadedWorkspaceIds = new Set(Object.keys(sessionsByWorkspaceIdRef.current));
      const cachedEntries = nextWorkspaces.map((workspace) => ({
        workspaceId: workspace.id,
        sessions: sessionsByWorkspaceIdRef.current[workspace.id] ?? [],
      }));
      // Prefer, in order: the URL-selected workspace (if it owns the session),
      // the user's last-active workspace from localStorage, the desktop's
      // activeId, the server's activeId, then the first known workspace.
      const persistedActiveId = readActiveWorkspaceId();
      let nextWorkspaceId = resolveRouteWorkspaceId(nextWorkspaces, [
        routeWorkspaceId,
        persistedActiveId,
        resolveWorkspaceListSelectedId(desktopList),
        list.activeId,
      ], desktopWorkspaces);
      if (selectedSessionId) {
        const match = cachedEntries.find((entry) =>
          entry.sessions.some((session) => session?.id === selectedSessionId),
        );
        if (match?.workspaceId) nextWorkspaceId = match.workspaceId;
      }

      setClient(legalworkClient);
      setBaseUrl(normalizedBaseUrl);
      setToken(resolvedToken);
      workspacesRef.current = nextWorkspaces;
      setHostToken(resolvedHostToken);
      setWorkspaces(nextWorkspaces);
      const nextSessionsByWorkspaceId = Object.fromEntries(cachedEntries.map((entry) => [entry.workspaceId, entry.sessions]));
      sessionsByWorkspaceIdRef.current = nextSessionsByWorkspaceId;
      setSessionsByWorkspaceId(nextSessionsByWorkspaceId);
      setErrorsByWorkspaceId((previous) => {
        const next: Record<string, string | null> = {};
        for (const workspace of nextWorkspaces) {
          next[workspace.id] = previous[workspace.id] ?? null;
        }
        return next;
      });
      setRetryingWorkspaceIds(
        cachedEntries.flatMap((entry) =>
          entry.sessions.length === 0 &&
          (entry.workspaceId === nextWorkspaceId || (!alreadyLoadedWorkspaceIds.has(entry.workspaceId) && wantedSessionLists(nextWorkspaceId).has(entry.workspaceId)))
            ? [entry.workspaceId]
            : [],
        ),
      );
      setLegacySelectedWorkspaceId(nextWorkspaceId);
      writeActiveWorkspaceId(nextWorkspaceId || null);
      // Record the chosen workspace on the server without restarting its
      // engine: delegated or scheduled work may already be running there.
      // Fire-and-forget; a transport failure is non-fatal to navigation.
      if (nextWorkspaceId && list.activeId !== nextWorkspaceId && !launchActivatedWorkspaceIdsRef.current.has(nextWorkspaceId)) {
        launchActivatedWorkspaceIdsRef.current.add(nextWorkspaceId);
        const nextWorkspace = nextWorkspaces.find((workspace) => workspace.id === nextWorkspaceId) ?? null;
        const nextEndpoint = endpointForWorkspace(nextWorkspace);
        if (nextEndpoint) {
          void nextEndpoint.client.activateWorkspace(nextEndpoint.workspaceId).catch(() => undefined);
        }
      }
      // A project or chat clicked in the not-yet-live start screen opens now,
      // if the live list still has the project.
      const intent = takeStartupIntent();
      if (intent && nextWorkspaces.some(workspace => workspace.id === intent.workspaceId)) {
        if (intent.sessionId) navigateToWorkspaceSession(intent.workspaceId, intent.sessionId);
        else navigate(workspaceSessionRoute(intent.workspaceId) + "?view=workspace");
      }
      recordInspectorEvent("route.refresh.complete", {
        workspaces: nextWorkspaces.length,
        selectedWorkspaceId: nextWorkspaceId,
        errors: {},
      });

      // Session list comes from OpenCode's index and can be slow on cold
      // boot. Kick it off in the background instead of blocking the route
      // so the UI is interactive immediately; the sidebar shows a
      // loading state per-workspace until the list arrives.
      const selectedWorkspace = nextWorkspaces.find((workspace) => workspace.id === nextWorkspaceId);
      // Only lists that can be seen; others load when shown (session-list-demand.ts).
      const wanted = wantedSessionLists(nextWorkspaceId);
      const backgroundWorkspaces = nextWorkspaces.filter(
        (workspace) => workspace.id === nextWorkspaceId || (!alreadyLoadedWorkspaceIds.has(workspace.id) && wanted.has(workspace.id)),
      );
      if (backgroundWorkspaces.length > 0) {
        const orderedWorkspaces = selectedWorkspace
          ? [selectedWorkspace, ...backgroundWorkspaces.filter((workspace) => workspace.id !== selectedWorkspace.id)]
          : backgroundWorkspaces;
        void loadWorkspaceSessionsInBackground(orderedWorkspaces);
      }
    } catch (error) {
      if (!isCurrent()) return;
      const message = describeRouteError(error);
      console.error("[session-route] refreshRouteState failed", error);
      recordInspectorEvent("route.refresh.error", {
        route: "session",
        message,
        preservedWorkspaceCount: desktopWorkspaces.length,
      });
      setRouteError(message);
      refreshConnectionError.current = message;
      if (!hasLoadedServerWorkspacesRef.current && desktopWorkspaces.length > 0) {
        const orderedDesktopWorkspaces = orderRouteWorkspaces(desktopWorkspaces, workspaceOrderIdsRef.current);
        workspacesRef.current = orderedDesktopWorkspaces;
        setWorkspaces(orderedDesktopWorkspaces);
        setLegacySelectedWorkspaceId((current) =>
          current || resolveWorkspaceListSelectedId(desktopList) || orderedDesktopWorkspaces[0]?.id || "",
        );
      }
    } finally {
      if (isCurrent()) setLoading(false);
      // Tell the boot overlay the first route data load has completed so
      // the overlay dismisses after BOTH the desktop boot and the workspace
      // list/sessions are ready.
      if (isCurrent()) {
        markBootRouteReady();
      }
    }
  }, [loadWorkspaceSessionsInBackground, markBootRouteReady, navigate, navigateToWorkspaceSession, wantedSessionLists]);
  const refreshRouteState = useMemo(() => createCoalescedRefresh(refreshOnce), [refreshOnce]);
  const reconnectRecovery = useMemo(() => createLocalReconnectRecovery(async () => {
    const workspace = workspacesRef.current.find(item => item.id === selectedWorkspaceId);
    const info = await ensureDesktopLocalLegalworkConnection({ route: "session", workspace, allWorkspaces: workspacesRef.current });
    if (!info) throw new Error(t("session.reconnect_failed"));
    await refreshRouteState();
    if (refreshConnectionError.current) throw new Error(refreshConnectionError.current);
  }), [selectedWorkspaceId, refreshRouteState]);
  const reconnect = useStore(reconnectRecovery);
  useEffect(() => {
    if (client) reconnectRecovery.getState().clear();
  }, [client, reconnectRecovery]);

  // Changing the URL selects a known project without rerunning desktop boot,
  // reconnecting the server, or reloading every project's sessions.
  useEffect(() => {
    if (!hasLoadedServerWorkspaces || !routeWorkspaceId || selectedWorkspaceId !== routeWorkspaceId) return;
    setLegacySelectedWorkspaceId(selectedWorkspaceId);
    writeActiveWorkspaceId(selectedWorkspaceId);
  }, [hasLoadedServerWorkspaces, routeWorkspaceId, selectedWorkspaceId]);
  const handleRuntimeSessionUpdated = useCallback((update: { sessionId: string; info: Record<string, unknown> }) => {
    if (!selectedWorkspaceId) return;
    setSessionsByWorkspaceId((current) => {
      const list = current[selectedWorkspaceId] ?? [];
      const nextList = upsertRuntimeSession(list, update);
      if (nextList === list) return current;
      const next = { ...current, [selectedWorkspaceId]: nextList };
      sessionsByWorkspaceIdRef.current = next;
      return next;
    });
  }, [selectedWorkspaceId]);

  useEffect(() => {
    workspacesRef.current = workspaces;
  }, [workspaces]);

  useEffect(() => {
    workspaceOrderIdsRef.current = workspaceOrderIds;
  }, [workspaceOrderIds]);

  useEffect(() => {
    const activeWorkspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    setWorkspaceConnectionOverrides((current) => {
      let changed = false;
      const next: Record<string, WorkspaceConnectionState> = {};
      for (const [workspaceId, state] of Object.entries(current)) {
        if (activeWorkspaceIds.has(workspaceId)) {
          next[workspaceId] = state;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [workspaces]);

  useEffect(() => {
    sessionsByWorkspaceIdRef.current = sessionsByWorkspaceId;
  }, [sessionsByWorkspaceId]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        if (cancelled) return;
        await refreshRouteState();
      } finally {
        if (cancelled) return;
      }
    })();

    const handleSettingsChange = () => {
      callbacksRef.current.onServerSettingsChanged();
      void refreshRouteState();
    };
    window.addEventListener("legalwork-server-settings-changed", handleSettingsChange);

    // Also retry on visibility flip independently — even when nobody else
    // dispatches the settings event.
    const handleVisibility = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState !== "visible") return;
      void refreshRouteState();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }

    return () => {
      cancelled = true;
      if (startupRetryTimerRef.current !== null) {
        window.clearTimeout(startupRetryTimerRef.current);
        startupRetryTimerRef.current = null;
      }
      window.removeEventListener("legalwork-server-settings-changed", handleSettingsChange);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
    };
  }, [refreshRouteState]);

  // Inspector wiring: publish the route's current state so an external
  // operator (or an AI driver using browser tools) can call
  // `window.__legalwork.snapshot()` or `window.__legalwork.slice("route")` and
  // see workspaces / sessions / connection info without walking the DOM.
  useEffect(() => {
    const dispose = publishInspectorSlice("route", () => ({
      loading,
      retryingWorkspaceIds,
      baseUrl,
      tokenPresent: token.length > 0,
      connected: Boolean(client),
      routeError,
      selectedSessionId,
      selectedWorkspaceId,
      persistedActiveWorkspaceId: readActiveWorkspaceId(),
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        displayNameResolved: workspace.displayNameResolved,
        workspaceType: workspace.workspaceType,
        path: workspace.path,
        sessionCount: (sessionsByWorkspaceId[workspace.id] ?? []).length,
        loading: retryingWorkspaceIds.includes(workspace.id),
        error: errorsByWorkspaceId[workspace.id] ?? null,
      })),
      sessionsByWorkspaceId: Object.fromEntries(
        Object.entries(sessionsByWorkspaceId).map(([wsId, items]) => [
          wsId,
          (items ?? []).map((session) => ({
            id: session?.id ?? null,
            title: session?.title ?? null,
            directory: session?.directory ?? null,
          })),
        ]),
      ),
    }));
    return dispose;
  }, [
    baseUrl,
    client,
    errorsByWorkspaceId,
    loading,
    retryingWorkspaceIds,
    selectedSessionId,
    selectedWorkspaceId,
    routeError,
    sessionsByWorkspaceId,
    token,
    workspaces,
  ]);

  // Once workspaces + sessions are loaded and the URL has no sessionId, try to
  // restore the last session the user opened in the active workspace.
  useEffect(() => {
    if (loading || globalWikiRoute) return;
    // The desktop registry can omit projects created through the server. Do not
    // replace a valid deep link while booting or using a stale offline list.
    if (routeWorkspaceId && !workspaces.some((workspace) => workspace.id === routeWorkspaceId)) {
      if (!hasLoadedServerWorkspaces) return;
      const fallbackWorkspaceId = workspaces.some((workspace) => workspace.id === legacySelectedWorkspaceId)
        ? legacySelectedWorkspaceId
        : workspaces[0]?.id || "";
      if (fallbackWorkspaceId) {
        navigateToWorkspaceSession(fallbackWorkspaceId, selectedSessionId, { replace: true });
      }
      return;
    }
    if (pathname.startsWith("/back-office") || pathname === "/time" || pathname.startsWith("/time/")) return;
    if (["/home", "/scheduled", "/calendar", "/projects", "/files", "/requests", "/tasks", "/workflows", "/recorder", "/evals"].includes(pathname)) return;
    if (!routeWorkspaceId && selectedWorkspaceId) {
      navigateToWorkspaceSession(selectedWorkspaceId, selectedSessionId, { replace: true });
      return;
    }
    if (selectedSessionId || !isSessionIndexRoute(pathname) || new URLSearchParams(search).get("view") === "workspace") return;
    if (!selectedWorkspaceId) return;
    const remembered = readLastSessionFor(selectedWorkspaceId);
    if (!remembered) return;
    const sessions = sessionsByWorkspaceId[selectedWorkspaceId] ?? [];
    if (!sessions.some((session) => session?.id === remembered)) return;
    navigateToWorkspaceSession(selectedWorkspaceId, remembered, { replace: true });
  }, [
    loading,
    hasLoadedServerWorkspaces,
    globalWikiRoute,
    legacySelectedWorkspaceId,
    navigateToWorkspaceSession,
    routeWorkspaceId,
    selectedSessionId,
    selectedWorkspaceId,
    sessionsByWorkspaceId,
    workspaces,
    pathname,
    search,
  ]);

  // Redirect to /welcome when no workspaces exist and the user hasn't
  // completed onboarding. This fires after the initial route refresh so
  // `loading` is false and we know for sure there are zero workspaces.
  useEffect(() => {
    if (loading || globalWikiRoute) return;
    if (workspaces.length > 0) return;
    if (local.prefs.hasCompletedOnboarding) return;
    navigate("/welcome", { replace: true });
  }, [globalWikiRoute, loading, local.prefs.hasCompletedOnboarding, navigate, workspaces.length]);

  // NOTE: Blueprint seeding was removed from the route.
  // It was firing `materializeBlueprintSessions` + a session re-fetch on every
  // workspace change, which cascaded setState updates and froze the UI after
  // a few rapid switches. Empty workspaces now simply show "No tasks yet." and
  // the user creates their first session explicitly via "New task". Seeding
  // can be reintroduced later as a one-shot triggered from a button or from
  // the onboarding flow, not from the route effect loop.
  useEffect(() => {
    if (!isDesktopRuntime()) return;
    if (loading) return;
    if (client) {
      reconnectAttemptedWorkspaceIdRef.current = "";
      return;
    }
    if (!selectedWorkspace || selectedWorkspace.workspaceType !== "local") return;
    const workspaceId = selectedWorkspace.id?.trim() ?? "";
    if (!workspaceId || reconnectAttemptedWorkspaceIdRef.current === workspaceId) return;
    reconnectAttemptedWorkspaceIdRef.current = workspaceId;

    void reconnectRecovery.getState().retry();
  }, [client, loading, selectedWorkspace, workspaces, reconnectRecovery]);

  const selectedWorkspaceRoot = selectedWorkspace?.path?.trim() || "";
  // Single source of truth for the selected workspace's server URL/token/id.
  // Projects use the user's selected LegalWork server connection.
  const selectedWorkspaceEndpoint = useMemo(
    () => resolveWorkspaceEndpoint(selectedWorkspace, { baseUrl, token, hostToken, localClient: client }),
    [baseUrl, hostToken, selectedWorkspace, token, client],
  );
  const selectedWorkspaceServerToken = selectedWorkspaceEndpoint?.token ?? "";
  const opencodeBaseUrl = selectedWorkspaceEndpoint?.opencodeBaseUrl ?? "";
  const selectedWorkspaceIsLoading = selectedWorkspaceRemoving || retryingWorkspaceIds.includes(selectedWorkspaceId);
  const selectedWorkspaceError = selectedWorkspaceRemoving ? null : errorsByWorkspaceId[selectedWorkspaceId] ?? null;
  const selectedSessionKnown = Boolean(
    selectedSessionId &&
      (sessionsByWorkspaceId[selectedWorkspaceId] ?? []).some((session) => session?.id === selectedSessionId),
  );
  const routeNotFoundMessage = (() => {
    if (loading || selectedWorkspaceRemoving || !client) return null;
    if (routeWorkspaceId && !selectedWorkspace) {
      return t("workspace.not_found");
    }
    if (selectedSessionId && !selectedWorkspaceIsLoading && !selectedSessionKnown) {
      return t("session.not_found_detail");
    }
    return null;
  })();
  // Boot-level loading blocks the whole UI. Session-list retries only fill the
  // sidebar; they must not gate the composer/New task.
  const effectiveLoading = loading;

  const opencodeClient = useMemo(
    () =>
      opencodeBaseUrl && selectedWorkspaceServerToken && !selectedWorkspaceError && !selectedWorkspaceRemoving
        ? createClient(opencodeBaseUrl, selectedWorkspaceRoot || undefined, {
            token: selectedWorkspaceServerToken,
            hostToken: selectedWorkspaceEndpoint?.hostToken,
            mode: "legalwork",
          })
        : null,
    [opencodeBaseUrl, selectedWorkspaceError, selectedWorkspaceRoot, selectedWorkspaceServerToken, selectedWorkspaceEndpoint?.hostToken, selectedWorkspaceRemoving],
  );
  // Inbox refreshes reach only lists that are loaded or can be seen.
  const loadShownSessionLists = useCallback((targets: RouteWorkspace[]) => {
    const wanted = wantedSessionLists(selectedWorkspaceId);
    return loadWorkspaceSessionsInBackground(targets.filter(workspace => wanted.has(workspace.id) || loadedSessionListIdsRef.current.has(workspace.id)));
  }, [loadWorkspaceSessionsInBackground, selectedWorkspaceId, wantedSessionLists]);
  // A project expanded in the sidebar, or named by a recent or pinned chat, loads its list then.
  useEffect(() => {
    const requestedSessionListIds = new Set<string>();
    const loadNewlyWanted = () => {
      const wanted = wantedSessionLists(selectedWorkspaceId);
      const missing = workspacesRef.current.filter(workspace => wanted.has(workspace.id) && !loadedSessionListIdsRef.current.has(workspace.id) && !requestedSessionListIds.has(workspace.id));
      for (const workspace of missing) requestedSessionListIds.add(workspace.id);
      if (missing.length) void loadWorkspaceSessionsInBackground(missing);
    };
    const stopDemand = useSessionListDemand.subscribe(loadNewlyWanted);
    const stopInbox = useSessionInboxStore.subscribe((state, previous) => { if (state.entries !== previous.entries) loadNewlyWanted(); });
    return () => { stopDemand(); stopInbox(); };
  }, [loadWorkspaceSessionsInBackground, selectedWorkspaceId, wantedSessionLists]);
  return {
    loadShownSessionLists,
    navigateToWorkspaceSession,
    routeWorkspaceId,
    selectedSessionId,
    loading,
    effectiveLoading,
    client,
    baseUrl,
    token,
    hostToken,
    workspaces,
    setWorkspaces,
    workspacesRef,
    workspaceOrderIds,
    setWorkspaceOrderIds,
    workspaceOrderIdsRef,
    sessionsByWorkspaceId,
    setSessionsByWorkspaceId,
    sessionsByWorkspaceIdRef,
    errorsByWorkspaceId,
    setErrorsByWorkspaceId,
    workspaceConnectionOverrides,
    routeError,
    setRouteError,
    legacySelectedWorkspaceId,
    setLegacySelectedWorkspaceId,
    retryingWorkspaceIds,
    setRetryingWorkspaceIds,
    forgetSession,
    startupRetryTimerRef,
    selectedWorkspaceId,
    selectedWorkspace,
    selectedWorkspaceRoot,
    selectedWorkspaceEndpoint,
    selectedWorkspaceServerToken,
    opencodeBaseUrl,
    opencodeClient,
    selectedWorkspaceIsLoading,
    selectedWorkspaceError,
    routeNotFoundMessage,
    endpointForWorkspace,
    refreshRouteState,
    reconnect,
    loadWorkspaceSessionsInBackground,
    rememberPendingCreatedSession,
    handleRuntimeSessionLoaded,
    handleRuntimeSessionUpdated,
  };
}
