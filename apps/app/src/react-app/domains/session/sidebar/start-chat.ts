import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { workspaceSessionRoute } from "@/react-app/shell/workspace-routes";
import { focusHomeComposer } from "../home/home-focus";
import { projectViewTab, usePanelTabStore, workspacePanelKey } from "../panel/panel-tab-store";
import { projectViewLabel } from "../panel/project-view";

/** Brings the project's Home tab to the front: the focused pane's, else any open one, else a new one. */
export function openProjectHome(projectId: string, store = usePanelTabStore) {
  const scope = workspacePanelKey(projectId);
  const panel = store.getState();
  const session = panel.sessions[scope];
  const focused = session?.panes.find(pane => pane.id === session.focusedPaneId);
  const homes = session?.tabs.filter(tab => tab.type === "project-view" && tab.view === "home") ?? [];
  const home = homes.find(tab => focused?.tabIds.includes(tab.id)) ?? homes[0];
  if (home) panel.selectTab(scope, home.id);
  else panel.openTab(scope, projectViewTab("home", projectViewLabel("home")));
}

/**
 * A new chat starts as the tab strip's Plus does: the project's Home tab comes
 * to the front of its workspace, with the cursor in its composer. Without a
 * project, Home opens, where the user picks one.
 */
export function useStartChat() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return useCallback((projectId: string | null) => {
    if (projectId) {
      openProjectHome(projectId);
      navigate(workspaceSessionRoute(projectId) + "?view=workspace");
    } else if (pathname !== "/home") navigate("/home");
    focusHomeComposer(projectId);
  }, [navigate, pathname]);
}
