/** @jsxImportSource react */
import * as React from "react";
import { AudioLines, BookOpen, CalendarDays, Database, Files, Folder, Globe, House, ListTodo, MessageSquare, Network, StickyNote, TableProperties } from "lucide-react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { DashboardIcon } from "@/react-app/design-system/dashboard-icon";
import { t } from "@/i18n";
import { AppIcon, type AppIconSource } from "../../apps/app-icon";
import type { DocumentDropEdge } from "./document-layout";
import { appPanelTab, newBackOfficeTab, projectViewTab, samePanelTab, usePanelTabStore, type PanelTab } from "./panel-tab-store";
import { projectViewLabel, type ProjectView } from "./project-view";

/** A pane, split at its edge when one is given. */
export type WorkspaceOpenDestination = { pane: string; edge?: DocumentDropEdge };

/** Something the tab strip's + opens, such as the browser, Back Office or an app. */
export type WorkspaceOpenItem = {
  /** "browser", "folders", "back-office", "reviews", "calendar", "tasks", "notes", "recordings", "dashboards", "wiki", "wiki-graph" or "app:<app id>". */
  id: string;
  label: string;
  icon: React.ReactNode;
  /** LegalWork's own pages, or the member's and the firm's apps ("Your apps"). */
  group: "page" | "app";
  disabled?: boolean;
  /** An app preview that is not saved yet. */
  preview?: boolean;
  /** Wiki page… first asks which page. An open tab is selected instead of opening again. Without a destination: the focused pane. */
  open: (destination?: WorkspaceOpenDestination) => void;
};

type WorkspaceOpenSource = {
  scope: string;
  /** Calendar, Tabular Review, Tasks, Notes, Recordings, Dashboards and apps. */
  projectPages: boolean;
  backOffice: boolean;
  apps: Array<AppIconSource & { id: string; name: string; preview: boolean }>;
  /** Shows the project's folders and files in the right-hand sidebar. */
  folders?: () => void;
  wiki?: (destination: WorkspaceOpenDestination) => void;
  wikiGraph?: (destination: WorkspaceOpenDestination) => void;
  /** Without it the Browser entry is disabled. */
  browser?: (destination: WorkspaceOpenDestination) => void;
};

/** The order of LegalWork's own entries. Apps follow. */
const ORDER = ["browser", "folders", "back-office", "reviews", "calendar", "tasks", "notes", "recordings", "dashboards", "wiki", "wiki-graph"];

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

/** The entries of a workspace's + menu, LegalWork's own first. */
export function workspaceOpenItems(source: WorkspaceOpenSource): WorkspaceOpenItem[] {
  const { scope } = source;
  const action = (open: (destination: WorkspaceOpenDestination) => void) => (destination?: WorkspaceOpenDestination) => open(destination ?? focusedPane(scope));
  const views = [
    ...(source.projectPages ? ["reviews", "calendar", "tasks", "notes", "recordings", "dashboards"] as const : []),
    ...(source.backOffice ? ["back-office"] as const : []),
  ] satisfies ProjectView[];
  const pages: WorkspaceOpenItem[] = [
    { id: "browser", label: t("side_panel.browser"), icon: <Globe />, group: "page", disabled: !source.browser, open: action(destination => source.browser?.(destination)) },
    ...source.folders ? [{ id: "folders", label: t("projects.folders_files"), icon: <Folder />, group: "page" as const, open: source.folders }] : [],
    ...views.map(view => ({ id: view, label: projectViewLabel(view), icon: <ProjectViewIcon view={view} />, group: "page" as const,
      open: action(destination => openTabAt(scope, view === "back-office" ? newBackOfficeTab(projectViewLabel(view)) : projectViewTab(view, projectViewLabel(view)), destination)) })),
    ...source.wiki ? [{ id: "wiki", label: t("wiki.open_page"), icon: <BookOpen />, group: "page" as const, open: action(source.wiki) }] : [],
    ...source.wikiGraph ? [{ id: "wiki-graph", label: t("wiki.graph"), icon: <Network />, group: "page" as const, open: action(source.wikiGraph) }] : [],
  ];
  return [
    ...pages.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id)),
    ...source.projectPages ? source.apps.map(app => ({ id: `app:${app.id}`, label: app.name, icon: <AppIcon app={app} className="size-4" />, group: "app" as const, preview: app.preview,
      open: action(destination => openTabAt(scope, appPanelTab(app.id, app.name), destination)) })) : [],
  ];
}

/** What + shows first, after New chat; the rest is under More and Your apps. The member's choice, the same in every project. */
export const usePinnedOpenItems = create<{ pinned: string[]; togglePin: (id: string) => void }>()(persist(set => ({
  pinned: ["browser", "back-office", "reviews"],
  togglePin: id => set(state => ({ pinned: state.pinned.includes(id) ? state.pinned.filter(item => item !== id) : [...state.pinned, id] })),
}), { name: "legalwork.plusMenu" }));

/** Splits the entries into those pinned to + (in the order they were pinned) and the others, in list order. */
export function splitPinnedItems(items: WorkspaceOpenItem[], pinned: string[]) {
  return {
    pinned: pinned.flatMap(id => items.filter(item => item.id === id)),
    pages: items.filter(item => item.group === "page" && !pinned.includes(item.id)),
    apps: items.filter(item => item.group === "app" && !pinned.includes(item.id)),
  };
}

export function ProjectViewIcon({ view }: { view: ProjectView }) {
  if (view === "back-office") return <Database />;
  if (view === "notes") return <StickyNote />;
  if (view === "recordings") return <AudioLines />;
  return view === "dashboards" ? <DashboardIcon /> : view === "files" ? <Files /> : view === "sessions" ? <MessageSquare /> : view === "home" ? <House /> : view === "calendar" ? <CalendarDays /> : view === "tasks" ? <ListTodo /> : <TableProperties />;
}
