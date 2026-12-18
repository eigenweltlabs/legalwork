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

/** Opens the project's workspace with this right-hand sidebar. Where the workspace shows already, only the sidebar opens. */
function useOpenProjectSidebar(panel: "files" | "details") {
  const navigate = useNavigate();
  const location = useLocation();
  return useCallback((workspaceId: string) => {
    useUiStateStore.getState().setFileSidebarState(workspacePanelKey(workspaceId), panel);
    if (!showsWorkspace(location, workspaceId)) navigate(workspaceSessionRoute(workspaceId) + "?view=workspace");
  }, [navigate, location, panel]);
}

/** The project's folders and files, in the right-hand sidebar. */
export const useOpenProjectFiles = () => useOpenProjectSidebar("files");
/** The project's details (name, sharing, matters and clients), in the right-hand sidebar. */
export const useOpenProjectDetails = () => useOpenProjectSidebar("details");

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

/**
 * Keeps Folders & files and the project's details in the sidebar: their old
 * addresses (links, other windows, the Projects page) and any Folders & files
 * tab open the sidebar instead. Project Home's address shows the details.
 */
export function ProjectFilesSidebarListener() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const match = matchPath("/workspace/:workspaceId/:page", pathname);
  const panel = match?.params.page === "files" ? "files" : match?.params.page === "project" ? "details" : null;
  const workspaceId = panel ? routeWorkspaceId(match?.params.workspaceId) : undefined;
  useEffect(() => {
    if (!workspaceId || !panel) return;
    useUiStateStore.getState().setFileSidebarState(workspacePanelKey(workspaceId), panel);
    const params = new URLSearchParams(search);
    params.set("view", "workspace");
    navigate({ pathname: workspaceSessionRoute(workspaceId), search: params.toString() }, { replace: true });
  }, [workspaceId, panel, search, navigate]);
  useEffect(() => {
    moveFilesTabsToSidebar(usePanelTabStore.getState());
    return usePanelTabStore.subscribe(moveFilesTabsToSidebar);
  }, []);
  return null;
}
