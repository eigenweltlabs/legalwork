/** @jsxImportSource react */
import * as React from "react";
import { AudioLines, BookOpen, CalendarDays, Database, Files, FolderInput, Globe, House, ListTodo, MessageSquare, Network, StickyNote, TableProperties } from "lucide-react";
import { DashboardIcon } from "@/react-app/design-system/dashboard-icon";
import { t } from "@/i18n";
import { AppIcon, type AppIconSource } from "../../apps/app-icon";
import type { DocumentDropEdge } from "./document-layout";
import { appPanelTab, besideProjectHome, newBackOfficeTab, projectViewTab, samePanelTab, usePanelTabStore, type PanelTab } from "./panel-tab-store";
import { projectViewLabel, type ProjectView } from "./project-view";

/** A pane, split at its edge when one is given. */
export type WorkspaceOpenDestination = { pane: string; edge?: DocumentDropEdge };

/** Something a workspace opens in a tab, such as Calendar, the browser or an app. */
export type WorkspaceOpenItem = {
  /** "files", "wiki", "wiki-graph", "calendar", "reviews", "tasks", "dashboards", "back-office", "browser" or "app:<app id>". */
  id: string;
  label: string;
  icon: React.ReactNode;
  /** LegalWork's own pages, or the member's and the firm's apps ("Your apps"). */
  group: "page" | "app";
  disabled?: boolean;
  /** An app preview that is not saved yet. */
  preview?: boolean;
  /** Files… and Wiki page… first ask which file or page. An open tab is selected instead of opening again.
   * Without a destination: beside its Project Home inside a Home tab, otherwise in the focused pane. */
  open: (destination?: WorkspaceOpenDestination) => void;
};

type WorkspaceOpenSource = {
  scope: string;
  /** Calendar, Tabular Review, Tasks, Dashboards and apps. */
  projectPages: boolean;
  backOffice: boolean;
  apps: Array<AppIconSource & { id: string; name: string; preview: boolean }>;
  /** Opens the Files… picker; without it the entry is disabled. */
  files?: (destination: WorkspaceOpenDestination) => void;
  wiki?: (destination: WorkspaceOpenDestination) => void;
  wikiGraph?: (destination: WorkspaceOpenDestination) => void;
  /** Without it the Browser entry is disabled. */
  browser?: (destination: WorkspaceOpenDestination) => void;
};

function focusedPane(scope: string): WorkspaceOpenDestination {
  const session = usePanelTabStore.getState().sessions[scope];
  return { pane: session?.focusedPaneId ?? session?.panes[0].id ?? "main" };
}

function openTabAt(scope: string, tab: PanelTab, { pane, edge }: WorkspaceOpenDestination) {
  const store = usePanelTabStore.getState();
  const open = store.sessions[scope]?.tabs.find(entry => samePanelTab(scope, tab, entry));
  if (open) store.selectTab(scope, open.id);
  else store.openTab(scope, tab, pane, edge);
}

/** The entries of a workspace's open menus. */
export function workspaceOpenItems(source: WorkspaceOpenSource): WorkspaceOpenItem[] {
  const { scope } = source;
  const action = (open: (destination: WorkspaceOpenDestination) => void) => (destination?: WorkspaceOpenDestination) => open(destination ?? focusedPane(scope));
  const views = [
    ...(source.projectPages ? ["calendar", "reviews", "tasks", "dashboards"] as const : []),
    ...(source.backOffice ? ["back-office"] as const : []),
  ] satisfies ProjectView[];
  return [
    { id: "files", label: t("side_panel.files"), icon: <FolderInput />, group: "page", disabled: !source.files, open: action(destination => source.files?.(destination)) },
    ...source.wiki ? [{ id: "wiki", label: t("wiki.open_page"), icon: <BookOpen />, group: "page" as const, open: action(source.wiki) }] : [],
    ...source.wikiGraph ? [{ id: "wiki-graph", label: t("wiki.graph"), icon: <Network />, group: "page" as const, open: action(source.wikiGraph) }] : [],
    ...views.map(view => ({ id: view, label: projectViewLabel(view), icon: <ProjectViewIcon view={view} />, group: "page" as const,
      open: action(destination => openTabAt(scope, view === "back-office" ? newBackOfficeTab(projectViewLabel(view)) : projectViewTab(view, projectViewLabel(view)), destination)) })),
    { id: "browser", label: t("side_panel.browser"), icon: <Globe />, group: "page", disabled: !source.browser, open: action(destination => source.browser?.(destination)) },
    ...source.projectPages ? source.apps.map(app => ({ id: `app:${app.id}`, label: app.name, icon: <AppIcon app={app} className="size-4" />, group: "app" as const, preview: app.preview,
      open: action(destination => openTabAt(scope, appPanelTab(app.id, app.name), destination)) })) : [],
  ];
}

const Items = React.createContext<{ scope: string; items: WorkspaceOpenItem[] } | null>(null);
const HomeTab = React.createContext<string | undefined>(undefined);

export function WorkspaceOpenItemsProvider({ scope, items, children }: { scope: string; items: WorkspaceOpenItem[]; children: React.ReactNode }) {
  const value = React.useMemo(() => ({ scope, items }), [scope, items]);
  return <Items.Provider value={value}>{children}</Items.Provider>;
}

/** Content of a Project Home tab: what it opens goes beside it. */
export function ProjectHomeTab({ id, children }: { id?: string; children: React.ReactNode }) {
  return <HomeTab.Provider value={id}>{children}</HomeTab.Provider>;
}

/** The workspace's open entries, inside its tabs. Inside a Project Home tab they open beside Home. */
export function useWorkspaceOpenItems(): WorkspaceOpenItem[] {
  const source = React.useContext(Items);
  const home = React.useContext(HomeTab);
  return React.useMemo(() => !source ? [] : !home ? source.items : source.items.map(item => ({ ...item,
    open: (destination?: WorkspaceOpenDestination) => item.open(destination ?? besideProjectHome(source.scope, home)) })), [source, home]);
}

export function ProjectViewIcon({ view }: { view: ProjectView }) {
  if (view === "back-office") return <Database />;
  if (view === "notes") return <StickyNote />;
  if (view === "recordings") return <AudioLines />;
  return view === "dashboards" ? <DashboardIcon /> : view === "files" ? <Files /> : view === "sessions" ? <MessageSquare /> : view === "home" ? <House /> : view === "calendar" ? <CalendarDays /> : view === "tasks" ? <ListTodo /> : <TableProperties />;
}
