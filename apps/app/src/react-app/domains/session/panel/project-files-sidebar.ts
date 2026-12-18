import { useCallback, useEffect } from "react";
import { matchPath, useLocation, useNavigate } from "react-router-dom";
import { useUiStateStore } from "@/react-app/shell/ui-state-store";
import { workspaceSessionRoute } from "@/react-app/shell/workspace-routes";
import { usePanelTabStore, workspacePanelKey, type PanelTabStore } from "./panel-tab-store";

// Folders & files is never a tab or a page of its own: it shows in the
// right-hand sidebar beside the project's tabs.

/** Whether `location` shows the project's workspace, where the sidebar sits. */
function showsWorkspace({ pathname, search }: { pathname: string; search: string }, workspaceId: string) {
  const route = workspaceSessionRoute(workspaceId);
  return pathname.startsWith(`${route}/`) || (pathname === route && new URLSearchParams(search).get("view") === "workspace");
}

/** Opens the project's workspace with its folders and files in the right-hand sidebar. Where the workspace shows already, only the sidebar opens. */
export function useOpenProjectFiles() {
  const navigate = useNavigate();
  const location = useLocation();
  return useCallback((workspaceId: string) => {
    useUiStateStore.getState().setFileSidebarState(workspacePanelKey(workspaceId), "files");
    if (!showsWorkspace(location, workspaceId)) navigate(workspaceSessionRoute(workspaceId) + "?view=workspace");
  }, [navigate, location]);
}

/** A Folders & files tab (from an earlier version, a drag or a stale link) closes, and its workspace's sidebar shows the files instead. */
export function moveFilesTabsToSidebar(state: PanelTabStore) {
  for (const [scope, session] of Object.entries(state.sessions)) {
    for (const tab of session.tabs) {
      if (tab.type !== "project-view" || tab.view !== "files") continue;
      state.closeTab(scope, tab.id);
      useUiStateStore.getState().setFileSidebarState(scope, "files");
    }
  }
}

/** The location keeps the ID encoded; a malformed one is no project. */
function routeWorkspaceId(value: string | undefined) {
  try { return value ? decodeURIComponent(value) : undefined; } catch { return undefined; }
}

/** Keeps Folders & files in the sidebar: its old address (links, other windows, the Projects page) and any such tab open the sidebar instead. */
export function ProjectFilesSidebarListener() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const workspaceId = routeWorkspaceId(matchPath("/workspace/:workspaceId/files", pathname)?.params.workspaceId);
  useEffect(() => {
    if (!workspaceId) return;
    useUiStateStore.getState().setFileSidebarState(workspacePanelKey(workspaceId), "files");
    const params = new URLSearchParams(search);
    params.set("view", "workspace");
    navigate({ pathname: workspaceSessionRoute(workspaceId), search: params.toString() }, { replace: true });
  }, [workspaceId, search, navigate]);
  useEffect(() => {
    moveFilesTabsToSidebar(usePanelTabStore.getState());
    return usePanelTabStore.subscribe(moveFilesTabsToSidebar);
  }, []);
  return null;
}
