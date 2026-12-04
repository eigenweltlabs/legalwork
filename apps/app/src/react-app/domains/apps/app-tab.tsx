import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { z } from "@legalwork/types/back-office";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useControlAction, type LegalworkControlAction } from "../../shell/control/control-provider";
import { workspaceSessionRoute } from "../../shell/workspace-routes";
import { appPanelTab, usePanelTabStore, workspacePanelKey, type AppPanelTab } from "../session/panel/panel-tab-store";
import { AppFrame } from "./app-frame";
import { useApps } from "./app-queries";

/** An app as a tab of a project. The tab is named by the app, or after it. */
export function AppProjectTab({ client, scope, tab, project }: {
  client: LegalworkServerClient;
  scope: string;
  tab: AppPanelTab;
  project: { id: string; name: string } | null;
}) {
  const { apps } = useApps(client);
  const name = apps.find((app) => app.id === tab.appId)?.name;
  const titled = useRef(false);
  useEffect(() => {
    if (name && !titled.current) usePanelTabStore.getState().updateTabLabel(scope, tab.id, name);
  }, [name, scope, tab.id]);
  const onTitle = useCallback((title: string) => {
    titled.current = title !== "";
    if (title || name) usePanelTabStore.getState().updateTabLabel(scope, tab.id, title || name || "");
  }, [name, scope, tab.id]);
  return <AppFrame client={client} appId={tab.appId} surface="project" project={project} onTitle={onTitle} />;
}

const openAppArgs = z.object({ appId: z.string().trim().min(1), workspaceId: z.string().trim().min(1).optional() });

/**
 * Lets an agent show an app it registered: on a page of its own, or as a tab
 * of a project. `shownWorkspaceId` is the project whose workbench this window
 * shows, and `onShow` brings its tabs to the front.
 */
export function useOpenAppAction(client: LegalworkServerClient | null, shownWorkspaceId: string, onShow: () => void) {
  const navigate = useNavigate();
  const location = useLocation();
  const latest = useRef({ client, shownWorkspaceId, onShow, pathname: location.pathname });
  latest.current = { client, shownWorkspaceId, onShow, pathname: location.pathname };
  const available = client !== null;
  const action = useMemo<LegalworkControlAction | null>(() => available ? {
    id: "apps.open",
    label: t("apps.open_action"),
    description: "Open a registered LegalWork app. Without workspaceId it opens on a page of its own; with the ID of a project it opens as a tab in that project, when the app's surfaces include \"project\".",
    sideEffect: "navigation",
    requiresArgs: true,
    args: [
      { name: "appId", type: "string", required: true, description: "The app's ID, as in its app.json." },
      { name: "workspaceId", type: "string", description: "The project to open the app in, as a tab." },
    ],
    execute: async (args) => {
      const current = latest.current;
      const input = openAppArgs.safeParse(args);
      if (!current.client || !input.success) throw new Error("Pass appId: the ID of a registered app.");
      const { appId, workspaceId } = input.data;
      // The registry itself: the agent may have registered the app a moment ago.
      const app = (await current.client.listApps()).find((item) => item.id === appId);
      if (!app) throw new Error(`No app "${appId}" is registered. Register its folder first.`);
      if (!workspaceId || !app.surfaces.includes("project")) {
        if (!app.surfaces.includes("page")) throw new Error(`The app "${appId}" only opens inside a project. Pass workspaceId.`);
        navigate(`/apps/${encodeURIComponent(app.id)}`);
        return { opened: true, appId: app.id, surface: "page", health: app.health };
      }
      if (!(await current.client.listWorkspaces()).items.some((workspace) => workspace.id === workspaceId))
        throw new Error(`There is no project "${workspaceId}" on this computer.`);
      const tab = appPanelTab(app.id, app.name);
      usePanelTabStore.getState().openTab(workspacePanelKey(workspaceId), tab, undefined, undefined, { besideChat: true });
      const workbench = workspaceSessionRoute(workspaceId);
      if (workspaceId === current.shownWorkspaceId && latest.current.pathname.startsWith(workbench)) current.onShow();
      else navigate(`${workbench}?view=workspace`);
      return { opened: true, appId: app.id, surface: "project", workspaceId, tabId: tab.id, health: app.health };
    },
  } : null, [available, navigate]);
  useControlAction(action);
}
