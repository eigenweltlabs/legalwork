import { useEffect } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useUiStateStore } from "@/react-app/shell/ui-state-store";
import { usePanelTabStore, type PanelTab } from "../session/panel/panel-tab-store";

/** How many apps Project Home shows under its chat box, before More. */
export const HOME_APP_SLOTS = 4;
/** A project without history shows these, so Home looks like a legal app from the start. */
const DEFAULT_HOME_APPS = ["browser", "folders", "back-office", "reviews"];
const PROJECT_SCOPE = "workspace:";

export const useHomeAppsStore = create<{
  /** Per project, the apps it used, the latest first. */
  recent: Record<string, string[]>;
  /** The member's pins, in the order they were pinned. They hold in every project: they are how this person works. */
  pinned: string[];
  use: (projectId: string, app: string) => void;
  togglePin: (app: string) => void;
}>()(persist((set) => ({
  recent: {},
  pinned: [],
  use: (projectId, app) => set(state => state.recent[projectId]?.[0] === app ? state : {
    recent: { ...state.recent, [projectId]: [app, ...(state.recent[projectId] ?? []).filter(id => id !== app)].slice(0, 12) },
  }),
  togglePin: (app) => set(state => ({ pinned: state.pinned.includes(app) ? state.pinned.filter(id => id !== app) : [...state.pinned, app] })),
}), { name: "legalwork.homeApps" }));

/**
 * The apps Home shows, out of those it can open (in their list order): pins
 * first, then the latest used, then the defaults. Apart from the pins they keep
 * the list's order, so a button does not move when it is used.
 */
export function homeAppRow(available: string[], recent: string[], pinned: string[]) {
  const pins = pinned.filter(id => available.includes(id)).slice(0, HOME_APP_SLOTS);
  const rest = [...new Set([...recent, ...DEFAULT_HOME_APPS])].filter(id => available.includes(id) && !pins.includes(id));
  const shown = [...rest, ...available.filter(id => !rest.includes(id) && !pins.includes(id))].slice(0, HOME_APP_SLOTS - pins.length);
  return [...pins, ...available.filter(id => shown.includes(id))];
}

/** Which of Home's apps a tab belongs to. Chats are Home's chat box, so they are none. */
export function homeAppForTab(tab: PanelTab) {
  if (tab.type === "project-view") return tab.view === "home" || tab.view === "sessions" ? null : tab.view === "files" ? "folders" : tab.view;
  if (tab.type === "review" || tab.type === "task" || tab.type === "recording") return `${tab.type}s`;
  if (tab.type === "view") return "dashboards";
  if (tab.type === "app") return `app:${tab.appId}`;
  if (tab.type === "wiki") return tab.location.kind === "graph" ? "wiki-graph" : "wiki";
  return tab.type === "browser" ? "browser" : null;
}

/** The apps on screen in each project's panes, as `[project, app]` by a key. */
function activeApps() {
  const apps = new Map<string, [string, string]>();
  for (const [scope, session] of Object.entries(usePanelTabStore.getState().sessions)) {
    if (!scope.startsWith(PROJECT_SCOPE)) continue;
    for (const pane of session.panes) {
      const tab = session.tabs.find(item => item.id === pane.activeTabId);
      const app = tab && homeAppForTab(tab);
      if (app) apps.set(JSON.stringify([scope, app]), [scope.slice(PROJECT_SCOPE.length), app]);
    }
  }
  return apps;
}

/** Counts an app as used in its project when it opens or its tab comes to the front, wherever that happens. Returns the stop. */
export function trackHomeAppUse() {
  const { use } = useHomeAppsStore.getState();
  let apps = activeApps();
  const stopTabs = usePanelTabStore.subscribe(() => {
    const next = activeApps();
    for (const [key, [projectId, app]] of next) if (!apps.has(key)) use(projectId, app);
    apps = next;
  });
  // Folders & files opens in the sidebar, not in a tab.
  let sidebars = useUiStateStore.getState().fileSidebarState;
  const stopSidebar = useUiStateStore.subscribe(({ fileSidebarState }) => {
    for (const [scope, panel] of Object.entries(fileSidebarState))
      if (panel === "files" && sidebars[scope] !== "files" && scope.startsWith(PROJECT_SCOPE)) use(scope.slice(PROJECT_SCOPE.length), "folders");
    sidebars = fileSidebarState;
  });
  return () => { stopTabs(); stopSidebar(); };
}

export function HomeAppUsageListener() {
  useEffect(trackHomeAppUse, []);
  return null;
}
