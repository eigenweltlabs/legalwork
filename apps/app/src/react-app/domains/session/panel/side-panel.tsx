import { setWorkdaySurfaces, workdayTab } from "../../../shell/workday-surfaces";
import { DashboardIcon } from "@/react-app/design-system/dashboard-icon";
import type { PanelTabDestination } from "./panel-tab-request";
import { ViewHostProvider } from "../../views/view-host";
import { documentControlTarget } from "./document-control-target";
import { DocumentControlSessions, useDocumentControlSessions } from "../../../shell/control/document-control-sessions";
import { isFileIntakeTarget, isFileSidebarDrag } from "./file-drop-intent";
import { acceptsProjectItemDrag, readProjectItemDrag, startProjectItemDrag } from "./project-item-drag";
import type { ProjectFileSource } from "@legalwork/types/project-files";
import { useProjectFiles } from "../../workspace/project-file-context";
import { getDisplaySessionTitle } from "@/app/lib/session-title";
import { writeProjectFileDrag } from "@/app/lib/project-file-drag";
import { acceptsProjectViewDrag, readProjectViewDrag, startProjectViewDrag } from "../sidebar/project-view-drag";
import { projectViewTab, samePanelTab, type ProjectViewTab } from "./panel-tab-store";
import { ProjectViewIcon, splitPinnedItems, usePinnedOpenItems, workspaceOpenItems, type WorkspaceOpenDestination, type WorkspaceOpenItem } from "./workspace-open-items";
import { useOpenProjectFiles } from "./project-files-sidebar";
import { backOfficeRecordPage } from "../../back-office/back-office-navigation";
import { ObjectIcon } from "../../back-office/object-icon";
import { AppIcon, type AppIconSource } from "../../apps/app-icon";
import { useApps } from "../../apps/app-queries";
import { AppProjectTab } from "../../apps/app-tab";
import { projectViewLabel } from "./project-view";
export { projectViewLabel } from "./project-view";
import { PanelTabDestinationProvider } from "./panel-tab-destination";
import { WorkspaceFilePicker } from "./workspace-file-picker";
/** @jsxImportSource react */
import * as React from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  AppWindow,
  AppWindowMac,
  ArrowRight,
  Grid2x2Plus,
  Ellipsis,
  LayoutGrid,
  Pin,
  Globe,
  Maximize2,
  Minimize2,
  FolderInput,
  FileText,
  ListTodo,
  Loader2,
  Plus,
  PanelRightClose,
  PanelsTopLeft,
  RotateCw,
  X,
  Workflow,
  MessageSquare,
  TableProperties,
  BookOpen,
} from "lucide-react";

import { openDesktopUrl } from "@/app/lib/desktop";
import { isMacPlatform } from "@/app/utils";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { PanelTab, PanelTabClose, PanelTabItem, PanelTabList, PanelTabScroller } from "@/components/panel-tabs";
import { ChatTabIcon, ChatTabIndicators } from "@/components/chat/chat-tab-icon";
import { toast } from "@/components/ui/sonner";
import { useQueryClient } from "@tanstack/react-query";
import { hasViewerFileDrag, readViewerFileDrop, viewerFileTabs } from "./viewer-file-drop";
import { acceptsSessionsDrag, readSessionsDrag, startSessionDrag } from "../sidebar/session-drag";
import { type ProjectView } from "./panel-tab-store";
import { projectFileDisplayName } from "../../workspace/project-note-title";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { PanelEmptyState, PanelHeaderPortal } from "@/react-app/design-system/panel-chrome";
import { cn } from "@/lib/utils";

import { ArtifactIcon } from "../artifacts/artifact-icon";
import { classifyOpenTarget } from "../artifacts/open-target";
import { confirmDiscardSessionDocuments, waitForDocumentDiscardPrompt } from "../artifacts/docx-document-state";
import { ArtifactPanel } from "../artifacts/artifact-panel";
import { ExpandedDocumentBar } from "../artifacts/expanded-document-bar";
import { MAX_DOCUMENT_PANES, layoutLeaves, siblingPaneIds, topLayoutLeaves, type DocumentDropEdge, type DocumentLayoutNode } from "./document-layout";
import { documentSplitDropEdge, fileExplorerSplitDropEdge } from "./document-split-drop";
import { insertTabBefore } from "./tab-strip-drop";
import { createTabStripPreview } from "./tab-strip-preview";
import { startNativeDragPreview } from "@/components/native-drag-preview";
import {
  type DocumentPaneState,
  type WorkspacePageTab,
  type BrowserPanelTab,
  usePanelTabStore,
  type PanelTab as PanelTabEntry,
  useSessionPanelState,
} from "./panel-tab-store";
import { ControlActionScope, useControlOpenFiles, useControlAction, type LegalworkControlAction } from "../../../shell/control/control-provider";
import type { OpenTarget } from "../artifacts/open-target";
import { useSidePanelTabs } from "./use-side-panel-tabs";
import { t } from "@/i18n";
import { RecordingTranscriptPanel } from "@/react-app/domains/recorder/recording-transcript-panel";
import { TaskPanel } from "@/react-app/domains/tasks/task-panel";
import { WorkflowEditorPanel } from "@/react-app/domains/settings/pages/workflow-editor-panel";
import { WorkflowResourceEditorPanel } from "@/react-app/domains/settings/pages/workflow-resource-editor-panel";
import type { WikiPanelTab } from "../../wiki/wiki-tabs";
import {
  computeBounds,
  getElectronBrowser,
  hasNativeBrowserOccluder,
  sameBounds,
} from "./utils";

import { DocumentPane } from "./document-pane";
import { ProjectReviews } from "../../reviews/project-reviews";

export type WorkspacePage = WorkspacePageTab & { showInNewTab?: boolean; icon: React.ReactNode; content: React.ReactNode | ((visible: boolean) => React.ReactNode) };
export type PageCatalog = {
  pages: WorkspacePage[];
  renderChat?: (sessionId: string, active: boolean) => React.ReactNode;
  focusMode?: boolean;
  resetLabel: string;
  onReset: () => void;
};

type SidePanelProps = {
  pageCatalog?: PageCatalog;
  tabDestination?: PanelTabDestination;
  controlSessionIds?: readonly string[];
  pageControlSessionId?: string;
  headerTarget?: HTMLElement | null;
  projects?: { id: string; name: string }[];
  sessionId: string;
  client: LegalworkServerClient | null;
  workspaceId: string | null;
  workspaceRoot: string;
  isRemoteWorkspace?: boolean;
  onClose?: () => void;
  visible?: boolean;
  projectId?: string;
  renderChat?: (sessionId: string, active: boolean) => React.ReactNode;
  notice?: React.ReactNode;
  onFocusChat?: (sessionId: string) => void;
  onCloseChat?: (sessionId: string, nextSessionId: string | null) => void;
  onNewChat?: (pane: string) => void;
  /** What an empty pane shows instead of its buttons: the project's New Chat, which becomes a chat tab once sent. */
  renderNewChat?: (pane: string) => React.ReactNode;
  onOpenWiki?: (destination: WorkspaceOpenDestination) => void;
  onOpenWikiGraph?: (destination: WorkspaceOpenDestination) => void;
  renderProjectView?: (view: ProjectView, active: boolean, tabId: string) => React.ReactNode;
  renderRequests?: (query:string, visible:boolean) => React.ReactNode;
  renderBackOffice?: (tab: ProjectViewTab, active: boolean) => React.ReactNode;
  onOpenTabWindow?: (tab: PanelTabEntry) => void;
  onDropChat?: (sessionIds: string[], pane: string, edge?: DocumentDropEdge) => void;
  renderWikiTab?: (tab: WikiPanelTab) => React.ReactNode;
};

// HMR can remount this module without unmounting BrowserPanelContent, leaving
// the native Electron browser overlay visible — hide it before the module reloads.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    getElectronBrowser()?.hide?.();
  });
}

type ViewerPane = string;

// All workspace tabs travel between panes using the same native drag payload.
const TAB_DRAG_TYPE = "application/x-legalwork-panel-tab";

const DROP_LABELS: Record<DocumentDropEdge, () => string> = {
  left: () => t("side_panel.drop_left"),
  right: () => t("side_panel.drop_right"),
  top: () => t("side_panel.drop_top"),
  bottom: () => t("side_panel.drop_bottom"),
};
const SPLIT_LABELS: Record<DocumentDropEdge, () => string> = {
  left: () => t("side_panel.split_left"),
  right: () => t("side_panel.split_right"),
  top: () => t("side_panel.split_top"),
  bottom: () => t("side_panel.split_bottom"),
};

type TabDrag = { id: string; pane: ViewerPane };

type TabDropZoneProps = {
  pane: ViewerPane;
  dragging: TabDrag | null;
  // Edge drops split the pane under the pointer.
  edge?: boolean;
  splitBlocked?: boolean;
  inset?: boolean;
  /** Only iframe/editor panes need a shield; forms retain explicit intake targets. */
  shieldFileDrops?: boolean;
  workspaceId?: string | null;
  onProjectItemDrop?: (tab: import("./project-item-drag").ProjectItemTab, pane: string, split?: DocumentDropEdge) => void;
  onProjectViewDrop?: (view: ProjectView, pane: string, split?: DocumentDropEdge) => void;
  onChatDrop?: (sessionIds: string[], pane: string, split?: DocumentDropEdge) => void;
  onTabInsert?: (tabId: string, beforeId: string | null) => void;
  label: string;
  onDrop: (tabId: string, split?: DocumentDropEdge) => void;
  onFileDrop?: (drop: ReturnType<typeof readViewerFileDrop>, pane: ViewerPane, split?: DocumentDropEdge) => void;
  className?: string;
  children: React.ReactNode;
};

const ViewPanel = React.lazy(() => import("../../views/view-panel").then(module => ({ default: module.ViewPanel })));
const ViewDraftPanel = React.lazy(() => import("../../views/view-panel").then(module => ({ default: module.ViewDraftPanel })));

export function TabDropZone({ pane, dragging, edge = false, splitBlocked = false, inset = false, shieldFileDrops = true, workspaceId, onChatDrop, onProjectViewDrop, onProjectItemDrop, onTabInsert, label, onDrop, onFileDrop, className, children }: TabDropZoneProps) {
  const [over, setOver] = React.useState<{ pane: ViewerPane; file: boolean; split: DocumentDropEdge | null } | null>(null);
  const zone = React.useRef<HTMLDivElement>(null);
  const shield = React.useRef<HTMLDivElement>(null);
  const accepts = dragging !== null && (edge || dragging.pane !== pane);

  React.useEffect(() => {
    const overlay = shield.current;
    if (!overlay) return;
    const hide = () => { overlay.hidden = true; };
    // Keep this listener registered even if an earlier window drop listener
    // rerenders the pane during capture. Moving the source can omit dragend.
    window.addEventListener("drop", hide, true);
    return () => window.removeEventListener("drop", hide, true);
  }, [inset]);

  React.useEffect(() => {
    const element = zone.current;
    if (!element) return;
    let preview: ReturnType<typeof createTabStripPreview> = null;
    const insertion = (event: DragEvent, id: string, scroll = true) => {
      preview ??= createTabStripPreview(element, id);
      return preview?.at(event.clientX, scroll) ?? null;
    };
    const clearInsertion = () => { preview?.clear(); preview = null; };
    const splitEdge = (event: DragEvent) => {
      const rect = element.getBoundingClientRect();
      const split = edge ? documentSplitDropEdge(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height) : null;
      return split;
    };
    const fileExplorer = (event: DragEvent) => event.target instanceof Element && Boolean(event.target.closest("[data-file-explorer]"));
    const explorerEdge = (event: DragEvent) => {
      if (!edge || (event.target instanceof Element && event.target.closest("[data-project-folder]"))) return null;
      const rect = element.getBoundingClientRect();
      return fileExplorerSplitDropEdge(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height);
    };
    const over = (event: DragEvent) => {
      const data = event.dataTransfer;
      if (!data) return;
      const chat = Boolean(workspaceId && onChatDrop && acceptsSessionsDrag(data, workspaceId));
      const view = Boolean(workspaceId && onProjectViewDrop && acceptsProjectViewDrag(data, workspaceId));
      const file = Boolean(onFileDrop) && !dragging && hasViewerFileDrag(data);
      const explorerMove = fileExplorer(event) && !isFileSidebarDrag(data);
      if (file && explorerMove && !explorerEdge(event)) { setOver(null); return; }
      if (file && !fileExplorer(event) && isFileIntakeTarget(event.target instanceof Element ? event.target.closest<HTMLElement>("[data-workspace-file-intake]")?.dataset.workspaceFileIntake : undefined, data, workspaceId)) { setOver(null); return; }
      const item = Boolean(workspaceId && onProjectItemDrop && acceptsProjectItemDrag(data, workspaceId));
      if (onTabInsert && dragging && data.types.includes(TAB_DRAG_TYPE)) {
        event.preventDefault(); event.stopPropagation(); data.dropEffect = "move";
        insertion(event, dragging.id);
        setOver(null);
        return;
      }
      const split = file && explorerMove ? explorerEdge(event) : splitEdge(event);
      const hit = item || view || chat || file || (accepts && data.types.includes(TAB_DRAG_TYPE) && (dragging?.pane !== pane || split));
      if (!hit) { setOver(null); return; }
      const target = pane;
      setOver((previous) => previous?.pane === target && previous.file === file && previous.split === split ? previous : { pane: target, file, split });
      event.preventDefault();
      event.stopPropagation();
      // File identity is only readable on drop. It may be an already-open
      // lone tab that can relocate even at the cap; the store decides atomically.
      data.dropEffect = file ? "copy" : split && splitBlocked && dragging ? "none" : "move";
    };
    const clearPreview = () => { setOver(null); clearInsertion(); };
    const stop = () => {
      if (shield.current) shield.current.hidden = true;
      clearPreview();
    };
    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !element.contains(event.relatedTarget)) { setOver(null); clearInsertion(); }
    };
    // Arm before the pointer reaches a PDF/HTML iframe: events inside its
    // document cannot bubble to this pane. Text/link drags keep their usual path.
    const start = (event: DragEvent) => {
      const overlay = shield.current;
      const data = event.dataTransfer;
      if (!overlay || !data) return;
      // Covering the source during dragstart can cancel Chromium's native drag.
      if (event.type === "dragstart" && event.target instanceof Node && element.contains(event.target)) return;
      if ((onFileDrop && shieldFileDrops && hasViewerFileDrag(data)) || data.types.includes(TAB_DRAG_TYPE) || (workspaceId && onChatDrop && acceptsSessionsDrag(data, workspaceId)) || (workspaceId && onProjectViewDrop && acceptsProjectViewDrag(data, workspaceId)) || (workspaceId && onProjectItemDrop && acceptsProjectItemDrag(data, workspaceId))) overlay.hidden = false;
    };
    const leaveWindow = (event: DragEvent) => {
      if (!event.relatedTarget && (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight || event.target === document || event.target === document.documentElement)) stop();
    };
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    const windowDrop = (event: DragEvent) => {
      // Keep the destination's insertion preview until its drop handler reads it.
      if (!(event.target instanceof Node) || !element.contains(event.target)) clearPreview();
    };
    // Regular pointer events resume after native dragging has ended.
    const resumePointerInput = () => { if (shield.current?.hidden === false) stop(); };
    const drop = (event: DragEvent) => {
      const data = event.dataTransfer;
      const tabId = data?.getData(TAB_DRAG_TYPE);
      if (onTabInsert && dragging && tabId === dragging.id) {
        const beforeId = insertion(event, tabId, false);
        stop();
        event.preventDefault(); event.stopPropagation();
        onTabInsert(tabId, beforeId);
        return;
      }
      stop();
      if (!data) return;
      const file = Boolean(onFileDrop) && !dragging && hasViewerFileDrag(data);
      const explorerMove = fileExplorer(event) && !isFileSidebarDrag(data);
      const split = file && explorerMove ? explorerEdge(event) : splitEdge(event);
      if (file) {
        if (explorerMove && !split) return;
        if (!fileExplorer(event) && isFileIntakeTarget(event.target instanceof Element ? event.target.closest<HTMLElement>("[data-workspace-file-intake]")?.dataset.workspaceFileIntake : undefined, data, workspaceId)) return;
        event.preventDefault();
        event.stopPropagation();
        onFileDrop?.(readViewerFileDrop(data), pane, split ?? undefined);
        return;
      }
      const item = workspaceId && onProjectItemDrop ? readProjectItemDrag(data, workspaceId) : null;
      if (item) { event.preventDefault(); event.stopPropagation(); onProjectItemDrop?.(item, pane, split ?? undefined); return; }
      const view = workspaceId && onProjectViewDrop ? readProjectViewDrag(data, workspaceId) : null;
      if (view) { event.preventDefault(); event.stopPropagation(); onProjectViewDrop?.(view, pane, split ?? undefined); return; }
      const chatIds = workspaceId && onChatDrop ? readSessionsDrag(data, workspaceId) : [];
      if (chatIds.length) { event.preventDefault(); event.stopPropagation(); onChatDrop?.(chatIds, pane, split ?? undefined); return; }
      if (!accepts || !tabId || (dragging?.pane === pane && !split)) return;
      event.preventDefault();
      event.stopPropagation();
      onDrop(tabId, split ?? undefined);
    };
    // Native capture follows the physical pane even when its editor is a React
    // portal, and receives the drop before the editor can consume it.
    element.addEventListener("dragenter", over, true);
    element.addEventListener("dragover", over, true);
    element.addEventListener("dragleave", leave);
    element.addEventListener("drop", drop, true);
    window.addEventListener("dragstart", start);
    window.addEventListener("dragenter", start, true);
    window.addEventListener("dragleave", leaveWindow, true);
    window.addEventListener("dragend", stop, true);
    window.addEventListener("drop", windowDrop, true);
    window.addEventListener("pointermove", resumePointerInput, true);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", cancel);
    return () => {
      clearInsertion();
      element.removeEventListener("dragenter", over, true);
      element.removeEventListener("dragover", over, true);
      element.removeEventListener("dragleave", leave);
      element.removeEventListener("drop", drop, true);
      window.removeEventListener("dragstart", start);
      window.removeEventListener("dragenter", start, true);
      window.removeEventListener("dragleave", leaveWindow, true);
      window.removeEventListener("dragend", stop, true);
      window.removeEventListener("drop", windowDrop, true);
      window.removeEventListener("pointermove", resumePointerInput, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", cancel);
    };
  }, [accepts, edge, splitBlocked, dragging?.pane, dragging?.id, shieldFileDrops, workspaceId, onChatDrop, onProjectViewDrop, onProjectItemDrop, onTabInsert, pane, onDrop, onFileDrop]);

  return (
    <div ref={zone} data-document-drop-pane={inset ? pane : undefined} className={cn("relative", className)}>
      {children}
      {inset && <div ref={shield} aria-hidden hidden data-viewer-drop-overlay data-viewer-drag-shield className="absolute inset-0 z-30" />}
      {over ? (
        <div
          aria-hidden
          data-viewer-drop-overlay
          data-document-drop-edge={over.split ?? "center"}
          className={cn(
            "pointer-events-none absolute z-40 flex items-center justify-center rounded-xl border border-primary/30 bg-primary/10 p-3 text-center text-xs font-medium text-primary shadow-[inset_0_0_0_1px_hsl(var(--background)/0.6),0_8px_28px_-16px_hsl(var(--foreground)/0.25)] transition-[top,right,bottom,left] duration-150 ease-out motion-reduce:transition-none",
            over.split && splitBlocked && "border-border bg-muted/60 text-muted-foreground",
          )}
          style={{
            top: over.split === "bottom" ? "50%" : 4,
            bottom: over.split === "top" ? "50%" : 4,
            left: over.split === "right" ? "50%" : 8,
            right: over.split === "left" ? "50%" : 8,
          }}
        >
          <span className="flex max-w-full items-center gap-2 rounded-lg border border-border/50 bg-background/95 px-3 py-2 shadow-sm">
            <PanelsTopLeft className="size-4 shrink-0" />
            {over.split && splitBlocked ? t("side_panel.pane_limit", { count: MAX_DOCUMENT_PANES }) : over.split ? DROP_LABELS[over.split]() : over.file ? t("side_panel.drop_to_open_here") : label}
          </span>
        </div>
      ) : null}
    </div>
  );
}

type SidePanelTabProps = {
  page?: WorkspacePage;
  /** An app tab's icon, while its app is on this computer. */
  appIcon?: AppIconSource;
  onReorder: (direction: -1 | 1) => void;
  tab: PanelTabEntry;
  workspaceId: string | null;
  fileSource?: ProjectFileSource;
  projectId?: string;
  pane: ViewerPane;
  destinations: DocumentPaneState[];
  canSplit: boolean;
  active: boolean;
  canMove: boolean;
  preview: boolean;
  onKeepOpen: () => void;
  onOpenWindow?: (tab: PanelTabEntry) => void;
  onSelect: (tabId: string) => void;
  onClose: (tab: PanelTabEntry) => void;
  onClosePane: (pane: ViewerPane) => void;
  onMove: (tabId: string, pane: string) => void;
  onSplit: (tabId: string, split: DocumentDropEdge) => void;
  onDragChange: (tabId: string | null) => void;
};

function SidePanelTab({ tab, page, appIcon, onReorder, workspaceId, fileSource, projectId, pane, destinations, canSplit, active, canMove, preview, onKeepOpen, onOpenWindow, onSelect, onClose, onClosePane, onMove, onSplit, onDragChange }: SidePanelTabProps) {
  const tabRef = React.useRef<HTMLDivElement>(null);
  const sourceName = useProjectFiles()?.projects.find(project => project.projectId === fileSource?.projectId)?.name;
  const backOffice = tab.type === "project-view" && tab.view === "back-office";
  const record = backOffice ? backOfficeRecordPage(tab.backOfficePath) : null;
  const label = tab.type === "chat" ? getDisplaySessionTitle(tab.label)
    : tab.type === "artifact" && tab.value && !tab.storage ? projectFileDisplayName(tab.value, tab.label)
    : tab.type === "project-view" && !backOffice ? projectViewLabel(tab.view)
    : page?.label ?? tab.label;
  const title = backOffice && label !== projectViewLabel("back-office") ? `${projectViewLabel("back-office")} · ${label}` : label;

  React.useEffect(() => {
    if (active) {
      tabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active]);

  const item = (
    <PanelTabItem
      value={tab.id}
      id={tab.id}
      // Pane resizing must move the strip and its tabs together, without
      // Reorder.Item springing back from their previous screen positions.
      transition={{ layout: { duration: 0 } }}
    >
      <div
        ref={tabRef}
        data-panel-tab-id={tab.id}
        className="relative"
        draggable
        onDragStart={(event) => {
          onKeepOpen();
          event.dataTransfer.setData(TAB_DRAG_TYPE, tab.id);
          event.dataTransfer.effectAllowed = "move";
          if (fileSource) { writeProjectFileDrag(event.dataTransfer, fileSource, projectId); event.dataTransfer.effectAllowed = "copyMove"; }
          if (projectId) {
            if (tab.type === "chat") startSessionDrag(event.dataTransfer, projectId, tab.sessionId);
            else if (tab.type === "project-view" && tab.view !== "back-office") startProjectViewDrag(event.dataTransfer, projectId, tab.view);
            else if (tab.type === "task" || tab.type === "review" || tab.type === "recording") startProjectItemDrag(event.dataTransfer, projectId, tab);
          }
          const surface = tabRef.current?.querySelector<HTMLElement>("[aria-pressed]");
          if (surface) startNativeDragPreview(event, surface);
          onDragChange(tab.id);
        }}
        onDragEnd={() => onDragChange(null)}
      >
        <PanelTab
          active={active}
          onClick={() => onSelect(tab.id)}
          onDoubleClick={onKeepOpen}
          aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
          onKeyDown={event => {
            if (!event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ||
                (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
            event.preventDefault();
            const button = event.currentTarget;
            onReorder(event.key === "ArrowLeft" ? -1 : 1);
            requestAnimationFrame(() => {
              if (button.isConnected && (document.activeElement === document.body || document.activeElement === button)) button.focus();
            });
          }}
          title={fileSource ? `${label} · ${sourceName ?? fileSource.projectId} / ${fileSource.path}` : preview ? `${label} · ${t("workspace.preview_hint")}` : title}
          aria-label={t("side_panel.select_tab", { label })}
        >
          {tab.type === "browser" ? (
            tab.favicon ? (
              <img src={tab.favicon} alt="" className="size-3.5 shrink-0 rounded-[2px]" />
            ) : tab.status === "loading" ? (
              <Loader2 className="animate-spin" />
            ) : (
              <Globe />
            )
          ) : tab.type === "requests" ? <ListTodo /> : tab.type === "workspace-page" ? page?.icon : tab.type === "app" ? (appIcon ? <AppIcon app={appIcon} className="size-4" /> : <AppWindow />) : tab.type === "project-view" ? (record ? <ObjectIcon id={record.objectId} /> : <ProjectViewIcon view={tab.view} />) : tab.type === "chat" ? <ChatTabIcon workspaceId={workspaceId} sessionId={tab.sessionId} /> : tab.type === "review" ? <TableProperties /> : tab.type === "task" ? (
            <ListTodo />
          ) : tab.type === "workflow" ? (
            <Workflow />
          ) : tab.type === "workflow-resource" || tab.type === "recording" ? (
            <FileText />
          ) : (tab.type === "view" || tab.type === "view-draft") ? <DashboardIcon /> : tab.type === "wiki" ? (
            tab.location.kind === "asset" ? <ArtifactIcon type={classifyOpenTarget(tab.location.path, "file")} /> : <BookOpen />
          ) : (
            <ArtifactIcon type={tab.preview} />
          )}
          <span className={cn("min-w-0 flex-1 truncate text-left", preview && "italic text-muted-foreground")}>{label}</span>
          {tab.type === "chat" && <ChatTabIndicators workspaceId={workspaceId} sessionId={tab.sessionId} />}
        </PanelTab>
        <PanelTabClose
          active={active}
          label={label}
          onClose={() => onClose(tab)}
        />
      </div>
    </PanelTabItem>
  );
  return <ContextMenu>
    <ContextMenuTrigger render={<div className="contents" />}>{item}</ContextMenuTrigger>
    <ContextMenuContent>
      {preview && <ContextMenuItem onClick={onKeepOpen}>{t("workspace.keep_open")}</ContextMenuItem>}
      {onOpenWindow && <ContextMenuItem onClick={() => onOpenWindow(tab)}><AppWindowMac />{t("side_panel.open_tab_window")}</ContextMenuItem>}
      {tab.type === "browser" && <>
        <ContextMenuItem disabled={!tab.url} onClick={() => void navigator.clipboard.writeText(tab.url).catch(() => toast.error(t("side_panel.copy_failed")))}>{t("side_panel.copy_link")}</ContextMenuItem>
        <ContextMenuItem disabled={!/^https?:\/\//i.test(tab.url)} onClick={() => void openDesktopUrl(tab.url)}>{t("markdown.open_externally")}</ContextMenuItem>
        <ContextMenuSeparator />
      </>}
      {destinations.map((destination, index) => <ContextMenuItem key={destination.id} disabled={!canMove || destination.id === pane} onClick={() => onMove(tab.id, destination.id)}>
        {t("side_panel.move_to_pane", { number: index + 1 })}
      </ContextMenuItem>)}
      {canSplit && <>
        {(["left", "right", "top", "bottom"] satisfies DocumentDropEdge[]).map(edge => <ContextMenuItem key={edge} onClick={() => onSplit(tab.id, edge)}>{SPLIT_LABELS[edge]()}</ContextMenuItem>)}
      </>}
      <ContextMenuSeparator />
      <ContextMenuItem onClick={() => onClose(tab)}>{t("panel_tabs.close_tab")}</ContextMenuItem>
      <ContextMenuItem onClick={() => onClosePane(pane)}>{t("side_panel.close_pane_tabs")}</ContextMenuItem>
      {tab.type === "browser" && <ContextMenuItem onClick={() => void getElectronBrowser()?.closeAllTabs?.()}>{t("side_panel.close_browser_tabs")}</ContextMenuItem>}
    </ContextMenuContent>
  </ContextMenu>;
}

type BrowserPanelContentProps = {
  tab: BrowserPanelTab;
  onClose: () => void;
  visible: boolean;
};

function BrowserPanelContent({
  tab,
  onClose,
  visible,
}: BrowserPanelContentProps) {
  const isAvailable = Boolean(getElectronBrowser());
  const [urlInput, setUrlInput] = React.useState(tab.url);
  const urlFocusedRef = React.useRef(false);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const urlInputRef = React.useRef<HTMLInputElement>(null);
  const shownRef = React.useRef(false);
  const boundsFrameRef = React.useRef<number | null>(null);
  const lastBoundsRef = React.useRef<{ x: number; y: number; width: number; height: number } | null>(null);

  React.useEffect(() => {
    if (!urlFocusedRef.current) {
      setUrlInput(tab.url);
    }
  }, [tab.id, tab.url]);

  const navigate = React.useCallback(() => {
    void getElectronBrowser()?.navigate?.(urlInput, tab.id);
  }, [urlInput, tab.id]);

  const back = React.useCallback(() => {
    void getElectronBrowser()?.back?.(tab.id);
  }, [tab.id]);

  const forward = React.useCallback(() => {
    void getElectronBrowser()?.forward?.(tab.id);
  }, [tab.id]);

  const reload = React.useCallback(() => {
    void getElectronBrowser()?.reload?.(tab.id);
  }, [tab.id]);

  const handleUrlKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      navigate();
      urlInputRef.current?.blur();
    }
  }, [navigate]);

  React.useLayoutEffect(() => {
    const browser = getElectronBrowser();
    const content = contentRef.current;
    if (!browser || !content || !isAvailable || !visible) {
      return;
    }

    const bounds = computeBounds(content);
    if (bounds.width < 1 || bounds.height < 1) {
      return;
    }

    browser.setBounds?.(bounds, tab.id);
    lastBoundsRef.current = bounds;
  });

  React.useLayoutEffect(() => {
    const browser = getElectronBrowser();
    const content = contentRef.current;

    if (!browser || !content || !isAvailable || !visible) {
      browser?.hide?.(tab.id);
      shownRef.current = false;
      lastBoundsRef.current = null;

      if (boundsFrameRef.current != null) {
        window.cancelAnimationFrame(boundsFrameRef.current);
        boundsFrameRef.current = null;
      }

      return;
    }

    let disposed = false;

    const resetNativeView = async () => {
      await browser.hide?.(tab.id);

      if (disposed) {
        return;
      }

      shownRef.current = false;
      lastBoundsRef.current = null;
      boundsFrameRef.current = window.requestAnimationFrame(watchBounds);
    };

    const syncBounds = () => {
      const bounds = computeBounds(content);

      if (bounds.width < 1 || bounds.height < 1 || hasNativeBrowserOccluder()) {
        if (shownRef.current) {
          browser.hide?.(tab.id);
          shownRef.current = false;
          lastBoundsRef.current = null;
        }

        return;
      }

      if (!shownRef.current) {
        browser.show?.(bounds, tab.id);
        shownRef.current = true;
        lastBoundsRef.current = bounds;
        return;
      }

      if (!sameBounds(lastBoundsRef.current, bounds)) {
        browser.setBounds?.(bounds, tab.id);
        lastBoundsRef.current = bounds;
      }
    };

    const watchBounds = () => {
      syncBounds();
      boundsFrameRef.current = window.requestAnimationFrame(watchBounds);
    };

    void resetNativeView();

    const observer = new ResizeObserver(syncBounds);

    observer.observe(content);
    const restoreHost = () => { shownRef.current = false; syncBounds(); };
    window.addEventListener("focus", restoreHost);
    window.addEventListener("resize", syncBounds);
    window.addEventListener("scroll", syncBounds, true);

    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("focus", restoreHost);
      window.removeEventListener("resize", syncBounds);
      window.removeEventListener("scroll", syncBounds, true);

      if (boundsFrameRef.current != null) {
        window.cancelAnimationFrame(boundsFrameRef.current);
        boundsFrameRef.current = null;
      }

      browser.hide?.(tab.id);
      shownRef.current = false;
      lastBoundsRef.current = null;
    };
  }, [isAvailable, visible, tab.id]);

  return (
    <>
      <div className="flex h-(--lw-panel-toolbar-height) shrink-0 items-center gap-1 border-b border-border/70 bg-background/80 px-2 backdrop-blur-xl">
        {isAvailable ? (
          <>
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={back}
                    disabled={!tab.canGoBack}
                    aria-label={t("side_panel.go_back")}
                  >
                    <ArrowLeft />
                  </Button>
                )}
              />
              <TooltipContent>Back</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={forward}
                    disabled={!tab.canGoForward}
                    aria-label={t("side_panel.go_forward")}
                  >
                    <ArrowRight />
                  </Button>
                )}
              />
              <TooltipContent>Forward</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={(
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={reload}
                    aria-label={t("side_panel.reload_page")}
                  >
                    {tab.status === "loading" ? <Loader2 className="animate-spin" /> : <RotateCw />}
                  </Button>
                )}
              />
              <TooltipContent>Reload</TooltipContent>
            </Tooltip>
            <InputGroup className="mx-1 h-8 flex-1 rounded-lg border-border/70 bg-muted/25">
              <InputGroupInput
                ref={urlInputRef}
                type="text"
                className="h-8 text-xs"
                value={urlInput}
                onChange={(event) => setUrlInput(event.target.value)}
                onKeyDown={handleUrlKeyDown}
                onFocus={() => {
                  urlFocusedRef.current = true;
                  urlInputRef.current?.select();
                }}
                onBlur={() => {
                  urlFocusedRef.current = false;
                }}
                placeholder={t("side_panel.address_placeholder")}
                aria-label={t("side_panel.address_label")}
                spellCheck={false}
                autoComplete="off"
              />
              <InputGroupAddon align="inline-start" className="ps-2">
                <Globe />
              </InputGroupAddon>
            </InputGroup>
          </>
        ) : (
          <p className="min-w-0 flex-1 truncate px-2 text-[13px] font-medium text-foreground">{t("side_panel.browser")}</p>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          title={t("side_panel.close_panel")}
          aria-label={t("side_panel.close_panel")}
        >
          <X />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {isAvailable ? <div ref={contentRef} className="h-full overflow-hidden" /> : (
          <PanelEmptyState
            icon={<Globe />}
            title={t("side_panel.desktop_only_title")}
            description={t("side_panel.desktop_only_body")}
          />
        )}
      </div>
    </>
  );
}

export function SidePanel(props: SidePanelProps) {
  const { controlSessionIds, pageControlSessionId } = props;
  const sessions = React.useMemo(() => pageControlSessionId
    ? [...new Set([...(controlSessionIds ?? []), pageControlSessionId])]
    : controlSessionIds ?? null, [controlSessionIds, pageControlSessionId]);
  return <DocumentControlSessions sessionIds={sessions}><SidePanelContent {...props} /></DocumentControlSessions>;
}

/** An entry of + with its pin: pinned entries show first in the menu, the others under More or Your apps. */
function OpenItemEntry({ item, pinned = false, onOpen, onTogglePin }: { item: WorkspaceOpenItem; pinned?: boolean; onOpen: () => void; onTogglePin: () => void }) {
  const label = t(pinned ? "side_panel.unpin_from_menu" : "side_panel.pin_to_menu", { name: item.label });
  return <DropdownMenuItem disabled={item.disabled} onClick={onOpen} className="group/open-item pe-1">
    {item.icon}<span className="min-w-0 flex-1 truncate">{item.label}</span>
    {item.preview && <span className="text-xs text-muted-foreground">{t("apps.preview.badge")}</span>}
    <button type="button" aria-label={label} title={label} aria-pressed={pinned}
      className={cn("grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
        !pinned && "opacity-0 group-hover/open-item:opacity-100 group-data-highlighted/open-item:opacity-100")}
      onClick={event => { event.preventDefault(); event.stopPropagation(); onTogglePin(); }}>
      <Pin className={cn("size-3.5", pinned && "fill-current")} />
    </button>
  </DropdownMenuItem>;
}

function SidePanelContent({
  pageCatalog, tabDestination,
  headerTarget,
  projects,
  sessionId,
  client,
  workspaceId,
  workspaceRoot,
  isRemoteWorkspace = false,
  onClose,
  renderChat,
  notice,
  visible: workspaceVisible = true,
  onFocusChat,
  onCloseChat,
  onNewChat, renderNewChat, onOpenWiki, onOpenWikiGraph, renderProjectView, renderRequests, renderBackOffice, onOpenTabWindow, onDropChat, projectId,
  renderWikiTab,
}: SidePanelProps) {
  const controlSessionIds = useDocumentControlSessions(sessionId);
  const { apps, drafts } = useApps(client);
  // Every app opens as a tab; a preview stands for its app until it is saved.
  const tabApps = [...drafts.map(app => ({ ...app, preview: true })), ...apps.filter(app => !drafts.some(draft => draft.id === app.id)).map(app => ({ ...app, preview: false }))]
    .sort((left, right) => left.name.localeCompare(right.name));
  const projectFiles = useProjectFiles();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = React.useState(false);
  const session = useSessionPanelState(sessionId);
  const { tabs, panes, tree } = session;
  const [destinations, setDestinations] = React.useState<Record<string, HTMLDivElement | null>>({});
  const destinationRefs = React.useRef(new Map<string, (element: HTMLDivElement | null) => void>());
  const destinationRef = (id: string) => {
    let ref = destinationRefs.current.get(id);
    if (!ref) {
      ref = element => setDestinations(current => current[id] === element ? current : { ...current, [id]: element });
      destinationRefs.current.set(id, ref);
    }
    return ref;
  };
  const unified = Boolean(renderChat || pageCatalog);
  const isPageWorkspace = Boolean(pageCatalog);
  const [compact, setCompact] = React.useState(false);
  const viewerRef = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (!unified || !workspaceVisible || !viewerRef.current) return;
    const element = viewerRef.current;
    const measure = () => {
      const width = element.getBoundingClientRect().width || element.offsetWidth;
      usePanelTabStore.getState().setWorkspaceWidth(sessionId, width);
      if (isPageWorkspace && width > 0) setCompact(width < 780);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [sessionId, unified, workspaceVisible, isPageWorkspace]);
  const [visited, setVisited] = React.useState<Set<string>>(() => new Set());
  React.useEffect(() => {
    setVisited(current => {
      const next = new Set([...current].filter(id => tabs.some(tab => tab.id === id)));
      panes.forEach(pane => { if (pane.activeTabId) next.add(pane.activeTabId); });
      return next.size === current.size && [...next].every(id => current.has(id)) ? current : next;
    });
  }, [tabs, panes]);
  const [lastDocumentId, setLastDocumentId] = React.useState<string | null>(null);
  const setFocusedTabId = (id: string | null) => {
    if (tabs.some(tab => tab.id === id && tab.type === "artifact")) setLastDocumentId(id);
    if (id) usePanelTabStore.getState().selectTab(sessionId, id);
  };
  const [filePicker, setFilePicker] = React.useState<WorkspaceOpenDestination | null>(null);
  const [openingFile, setOpeningFile] = React.useState<string | null>(null);
  const importing = React.useRef(false);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const openFilesInViewer = React.useCallback(async (drop: ReturnType<typeof readViewerFileDrop>, pane?: ViewerPane, split?: DocumentDropEdge) => {
    if (importing.current) return;
    if (!client || !workspaceId) { toast.error(t("side_panel.wait_for_workspace")); return; }
    let destination = pane;
    let pendingSplit = split;
    importing.current = true;
    setOpeningFile(drop.projects[0]?.name ?? drop.workspace?.name ?? drop.storage?.name ?? drop.memory?.name ?? drop.files[0]?.name ?? null);
    try {
      for await (const tab of viewerFileTabs(client, workspaceId, drop, client.baseUrl)) {
        if (!mounted.current) return;
        const store = usePanelTabStore.getState();
        const before = store.sessions[sessionId];
        if (destination && before && !before.panes.some(pane => pane.id === destination)) { toast.error(t("side_panel.drop_target_closed")); break; }
        store.openTab(sessionId, tab, destination, pendingSplit);
        if (!await waitForDocumentDiscardPrompt() || !mounted.current) break;
        const next = usePanelTabStore.getState().sessions[sessionId];
        const opened = next?.tabs.find(entry => samePanelTab(sessionId, tab, entry));
        if (next === before && pendingSplit) {
          if (before.panes.length >= MAX_DOCUMENT_PANES) toast.info(t("side_panel.pane_limit", { count: MAX_DOCUMENT_PANES }));
          break;
        }
        const openedPane = next?.panes.find(pane => pane.activeTabId === opened?.id);
        if (!opened || !openedPane) break;
        destination = openedPane.id;
        pendingSplit = undefined;
        setFocusedTabId(opened.id);
      }
      void queryClient.invalidateQueries({ queryKey: ["workspace-files", workspaceId] });
    } catch (error) {
      toast.error(t("side_panel.file_open_failed"), { description: error instanceof Error ? error.message : t("side_panel.file_copy_failed") });
    } finally { importing.current = false; if (mounted.current) setOpeningFile(null); }
  }, [client, workspaceId, sessionId, queryClient]);

  const focusedId = panes.find(pane => pane.id === session.focusedPaneId)?.activeTabId ?? panes[0].activeTabId;
  React.useEffect(() => {
    if (tabs.some(tab => tab.type === "artifact" && tab.id === focusedId)) setLastDocumentId(focusedId ?? null);
  }, [focusedId, tabs]);
  const workdayLayout = React.useRef(Symbol("workday layout"));
  React.useEffect(() => {
    const resources = workspaceVisible && !isRemoteWorkspace ? tabs.flatMap(tab => {
      const resource = workdayTab(tab, workspaceId, tab.id === focusedId);
      return resource && (resource.focused || resource.type === "document") ? [resource] : [];
    }) : [];
    setWorkdaySurfaces(workdayLayout.current, resources);
  }, [workspaceVisible, isRemoteWorkspace, workspaceId, tabs, focusedId]);
  React.useEffect(() => {
    const key = workdayLayout.current;
    return () => setWorkdaySurfaces(key, []);
  }, []);
  const controlDocumentId = documentControlTarget(tabs.filter(tab => tab.type === "artifact" && panes.some(pane => pane.activeTabId === tab.id)).map(tab => tab.id), focusedId, lastDocumentId);
  const transcriptTargets = usePanelTabStore((state) => state.transcriptArtifactTargets[sessionId]);
  const openFiles = React.useMemo(() => tabs.flatMap((tab) => {
    if (tab.type !== "artifact") return [];
    const relativePath = tab.sourceProject?.path ?? tab.value ?? transcriptTargets?.find((target) => target.id === tab.id)?.value;
    const path = relativePath && tab.source ? `${tab.source.workspaceRoot.replace(/[/\\]+$/, "")}/${relativePath}` : relativePath;
    const active = workspaceVisible && tab.id === controlDocumentId;
    return path ? [{ id: tab.id, sessionId, name: tab.label, path, active, workspaceId: tab.sourceProject?.workspaceId ?? tab.source?.workspaceId ?? workspaceId ?? undefined, projectId: tab.sourceProject?.projectId ?? tab.source?.workspaceId ?? projectId }] : [];
  }), [tabs, transcriptTargets, sessionId, controlDocumentId, workspaceVisible, workspaceId, projectId]);
  useControlOpenFiles(openFiles);
  const isBrowserAvailable = Boolean(getElectronBrowser());

  const { createTab, closeTab, selectTab, reorderTabs } = useSidePanelTabs(sessionId, workspaceVisible && (!isPageWorkspace || Boolean(workspaceId)));
  const openProjectFiles = useOpenProjectFiles();
  const pins = usePinnedOpenItems();
  const openItems = workspaceOpenItems({
    scope: sessionId, projectPages: Boolean(renderProjectView), backOffice: Boolean(renderBackOffice), apps: tabApps,
    folders: renderProjectView && projectId ? () => openProjectFiles(projectId) : undefined, wiki: onOpenWiki, wikiGraph: onOpenWikiGraph,
    browser: isBrowserAvailable ? ({ pane, edge }) => void createTab(undefined, pane, edge) : undefined,
  });
  const menu = splitPinnedItems(openItems, pins.pinned);
  const navigate = useNavigate();
  const closeDocumentTab = React.useCallback(function closeDocument(tab: PanelTabEntry) {
    const switching = tab.type !== "workflow" && tab.type !== "workflow-resource";
    if (!confirmDiscardSessionDocuments(sessionId, [tab.id], undefined, switching, () => { if (mounted.current) closeDocument(tab); })) return;
    const source = panes.find(pane => pane.tabIds.includes(tab.id));
    closeTab(tab);
    const next = usePanelTabStore.getState().sessions[sessionId];
    if (!next || next.tabs.some(entry => entry.id === tab.id)) return;
    if (tab.type === "chat") {
      const replacementChat = next.tabs.find(entry => entry.type === "chat" && next.panes.some(pane => pane.activeTabId === entry.id));
      onCloseChat?.(tab.sessionId, replacementChat?.type === "chat" ? replacementChat.sessionId : null);
    }
    if (!source || focusedId !== tab.id) return;
    const replacement = next.panes.find(pane => pane.id === source.id) ??
      siblingPaneIds(tree, source.id).flatMap(id => next.panes.filter(pane => pane.id === id))[0];
    setFocusedTabId(replacement?.activeTabId ?? next.activeTabId);
  }, [closeTab, focusedId, panes, sessionId, tree, onCloseChat]);
  const closePaneTabs = React.useCallback(function closePane(paneId: ViewerPane) {
    if (!mounted.current) return;
    const current = usePanelTabStore.getState().sessions[sessionId];
    const pane = current?.panes.find(pane => pane.id === paneId);
    if (!pane) return;
    const closing = current.tabs.filter(tab => pane.tabIds.includes(tab.id));
    // Ask once for this pane's drafts before closing any of its tabs. Re-read
    // the pane when the dialog resolves; another pane must never be affected.
    if (!confirmDiscardSessionDocuments(sessionId, closing.map(tab => tab.id), undefined, false, () => closePane(paneId))) return;
    closing.forEach(closeDocumentTab);
  }, [sessionId, closeDocumentTab]);
  const moveToPane = React.useCallback((tabId: string, pane: string, split?: DocumentDropEdge) => {
    const store = usePanelTabStore.getState();
    const before = store.sessions[sessionId];
    store.moveTab(sessionId, tabId, pane, split);
    const next = usePanelTabStore.getState().sessions[sessionId];
    if (next !== before && next?.panes.some(pane => pane.activeTabId === tabId)) {
      // Keep native browser selection in step too, otherwise its next state
      // event reselects the old browser tab after a move/reorder.
      selectTab(tabId);
      const moved = next.tabs.find(tab => tab.id === tabId);
      if (moved?.type === "chat") onFocusChat?.(moved.sessionId);
    }
    else if (split && before?.panes.length >= MAX_DOCUMENT_PANES) toast.info(t("side_panel.pane_limit", { count: MAX_DOCUMENT_PANES }));
  }, [sessionId, onFocusChat, selectTab]);
  const [draggingTabId, setDraggingTabId] = React.useState<string | null>(null);
  const [tabNotice, setTabNotice] = React.useState("");
  React.useEffect(() => {
    let dropCleanup: number | undefined;
    const start = (event: DragEvent) => {
      window.clearTimeout(dropCleanup);
      const id = projectId ?? workspaceId;
      const view = id && event.dataTransfer ? readProjectViewDrag(event.dataTransfer, id) : null;
      // An already-open page is a move, including relocation at the pane limit.
      const item = id && event.dataTransfer ? readProjectItemDrag(event.dataTransfer, id) : null;
      const chats = id && event.dataTransfer ? readSessionsDrag(event.dataTransfer, id) : [];
      if (view) setDraggingTabId(`project-view:${view}`);
      else if (item) setDraggingTabId(item.id);
      else if (chats.length === 1) setDraggingTabId(`chat:${chats[0]}`);
    };
    const stop = () => {
      window.clearTimeout(dropCleanup);
      dropCleanup = undefined;
      setDraggingTabId(null);
    };
    const afterDrop = () => {
      window.clearTimeout(dropCleanup);
      dropCleanup = window.setTimeout(stop);
    };
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    window.addEventListener("dragstart", start);
    // Keep the source through drop dispatch so the destination can insert it at
    // the requested position, then reset it even when the source has unmounted.
    window.addEventListener("drop", afterDrop, true);
    window.addEventListener("dragend", stop, true);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", cancel);
    return () => {
      window.clearTimeout(dropCleanup);
      window.removeEventListener("dragstart", start);
      window.removeEventListener("drop", afterDrop, true);
      window.removeEventListener("dragend", stop, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", cancel);
    };
  }, [projectId, workspaceId]);
  const draggingTab = React.useMemo<TabDrag | null>(() => {
    const pane = panes.find(pane => pane.tabIds.includes(draggingTabId ?? ""));
    return draggingTabId && pane ? { id: draggingTabId, pane: pane.id } : null;
  }, [draggingTabId, panes]);

  const seedArtifactOverflowControlAction = React.useMemo<LegalworkControlAction | null>(() => {
    if (!import.meta.env.DEV || isPageWorkspace) return null;

    return {
      id: "eval.artifact_tabs.seed_overflow",
      label: "Seed artifact tab overflow eval data",
      description: "Create many markdown artifacts and open them in the right-side artifact tab strip.",
      sideEffect: "mutation",
      disabled: !client || !workspaceId,
      args: [{ name: "count", type: "number", description: "Number of artifact tabs to create." }],
      previewArgs: { count: 18 },
      execute: async (args) => {
        if (!client || !workspaceId) return { ok: false, error: "Workspace client is not ready." };

        let count = 18;
        if (args && typeof args === "object" && "count" in args && typeof args.count === "number") {
          count = Math.max(12, Math.min(30, Math.floor(args.count)));
        }

        const targets: OpenTarget[] = [];
        const store = usePanelTabStore.getState();

        for (let index = 1; index <= count; index += 1) {
          const padded = String(index).padStart(2, "0");
          const value = `artifacts/overflow-tab-${padded}.md`;
          const label = `overflow-tab-${padded}.md`;
          const content = `# Overflow tab ${padded}\n\nGenerated by the artifact tab overflow eval.\n`;

          await client.writeWorkspaceFile(workspaceId, { path: value, content, baseUpdatedAt: null });

          const target: OpenTarget = {
            id: `file:${value}`,
            kind: "file",
            value,
            name: label,
            preview: "markdown",
            confidence: 100,
            reason: "eval",
            exists: true,
            size: content.length,
          };

          targets.push(target);
          store.openTab(sessionId, {
            id: target.id,
            type: "artifact",
            label: target.name,
            preview: target.preview,
          });
        }

        store.syncTranscriptArtifacts(sessionId, targets);
        store.selectTab(sessionId, targets[targets.length - 1]?.id ?? "");

        return { ok: true, count: targets.length, activeTabId: targets[targets.length - 1]?.id ?? null };
      },
    };
  }, [client, sessionId, workspaceId, isPageWorkspace]);
  useControlAction(seedArtifactOverflowControlAction);

  React.useEffect(() => {
    if (!workspaceVisible) return;
    const focusedTabs = () => {
      const pane = panes.find(pane => pane.activeTabId === focusedId) ?? panes[0];
      return { pane, paneTabs: tabs.filter(tab => pane.tabIds.includes(tab.id)) };
    };
    const activate = (tab: PanelTabEntry) => {
      selectTab(tab.id); setFocusedTabId(tab.id);
      if (tab.type === "chat") onFocusChat?.(tab.sessionId);
    };
    const selectNumberedTab = (number: number) => {
      const { paneTabs } = focusedTabs();
      const tab = paneTabs.at(number === 9 ? -1 : number - 1);
      if (tab) activate(tab);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const mod = isMacPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (mod && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        selectNumberedTab(Number(event.key));
        return;
      }
      const { pane, paneTabs } = focusedTabs();
      if (!event.ctrlKey || event.altKey || event.metaKey || event.key !== "Tab" || paneTabs.length < 2) return;
      const index = paneTabs.findIndex(tab => tab.id === pane.activeTabId);
      event.preventDefault();
      const next = paneTabs[(index + (event.shiftKey ? -1 : 1) + paneTabs.length) % paneTabs.length];
      activate(next);
    };
    // Native accelerators also reach us while an embedded website or iframe has focus.
    const handleNativeSelectTab = (event: Event) => {
      const number: unknown = event instanceof CustomEvent ? event.detail : null;
      if (typeof number === "number" && Number.isInteger(number) && number >= 1 && number <= 9) selectNumberedTab(number);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("legalwork:native-menu:select-tab", handleNativeSelectTab);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("legalwork:native-menu:select-tab", handleNativeSelectTab);
    };
  }, [panes, tabs, focusedId, selectTab, onFocusChat, workspaceVisible]);

  const portaledHeader = expanded ? null : headerTarget;
  const [liveSizes, setLiveSizes] = React.useState<Record<string, Record<string, number>>>({});
  const layoutGeneration = React.useRef(0);
  const generation = layoutGeneration.current;
  // A narrow page workspace shows the focused pane through the same strip.
  // Its saved desktop tree and editor hosts survive the change in width.
  const singlePane = compact || pageCatalog?.focusMode;
  const displayedTree: DocumentLayoutNode = singlePane
    ? { type: "pane", id: session.focusedPaneId ?? panes[0].id } : tree;
  const topPaneIds = topLayoutLeaves(displayedTree);
  const controlsPane = topPaneIds[topPaneIds.length - 1];
  const orderedPanes = layoutLeaves(tree).flatMap(id => panes.filter(pane => pane.id === id));
  const workspaceControls = !unified && <div className="ml-auto flex shrink-0">
    <Button variant="ghost" size="icon-sm" onClick={() => setExpanded(!expanded)} aria-label={expanded ? t("side_panel.restore_workspace") : t("side_panel.expand_workspace")} title={expanded ? t("side_panel.restore_workspace") : t("side_panel.expand_workspace")}>
      {expanded ? <Minimize2 /> : <Maximize2 />}
    </Button>
    {onClose && <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("side_panel.close_preview")} title={t("side_panel.close_preview")}><PanelRightClose /></Button>}
  </div>;

  const dropProjectTab = (tab: PanelTabEntry, pane: string, edge?: DocumentDropEdge) => {
    const store = usePanelTabStore.getState();
    const before = store.sessions[sessionId];
    store.openTab(sessionId, tab, pane, edge);
    if (edge && before?.panes.length >= MAX_DOCUMENT_PANES && usePanelTabStore.getState().sessions[sessionId] === before) toast.info(t("side_panel.pane_limit", { count: MAX_DOCUMENT_PANES }));
  };
  const strip = (pane: DocumentPaneState, docked = false) => {
    const paneTabs = tabs.filter(tab => pane.tabIds.includes(tab.id));
    const canMove = panes.length > 1 || paneTabs.length > 1;
    return <TabDropZone workspaceId={projectId ?? workspaceId} onChatDrop={onDropChat} onProjectViewDrop={renderProjectView ? (view, pane, split) => dropProjectTab(projectViewTab(view, projectViewLabel(view)), pane, split) : undefined} onProjectItemDrop={renderProjectView ? dropProjectTab : undefined} pane={pane.id} dragging={draggingTab} label={t("side_panel.drop_to_move_here")} onDrop={id => moveToPane(id, pane.id)} onTabInsert={(id, beforeId) => {
      moveToPane(id, pane.id);
      const current = usePanelTabStore.getState().sessions[sessionId];
      const destination = current?.panes.find(item => item.id === pane.id);
      if (destination) reorderTabs(insertTabBefore(current.tabs.filter(tab => destination.tabIds.includes(tab.id)).map(tab => tab.id), id, beforeId));
    }} onFileDrop={client && workspaceId ? openFilesInViewer : undefined} className={cn("shrink-0 titlebar-no-drag", docked ? "h-full" : "lw-pane-tabstrip bg-muted/35", !docked && pane.id === orderedPanes[0]?.id && "lw-pane-tabstrip-first")}>
      <div data-window-caption-controls={docked && pane.id === controlsPane} className={cn("flex items-center gap-1 px-2", docked ? "h-full" : "h-11 border-b border-border/70")}>
        <PanelTabScroller>
          <PanelTabList values={paneTabs.map(tab => tab.id)} onReorder={reorderTabs}>
            {paneTabs.map(tab => <SidePanelTab key={tab.id} workspaceId={workspaceId} projectId={projectId} tab={tab}
              page={pageCatalog?.pages.find(page => page.id === tab.id)}
              appIcon={tab.type === "app" ? tabApps.find(app => app.id === tab.appId) : undefined}
              onReorder={direction => {
                const index = paneTabs.indexOf(tab), next = index + direction;
                if (next < 0 || next >= paneTabs.length) return;
                const ids = paneTabs.map(item => item.id);
                ids.splice(next, 0, ...ids.splice(index, 1));
                reorderTabs(ids);
                const label = pageCatalog?.pages.find(page => page.id === tab.id)?.label ?? tab.label;
                setTabNotice(t("panel_tabs.tab_position", { tab: label, position: next + 1, total: ids.length }));
              }} fileSource={tab.type === "artifact" ? tab.sourceProject ?? (client && workspaceId && (tab.value || tab.storage) ? projectFiles?.identify(client, workspaceId, { name: tab.label, path: tab.storage?.file.path ?? tab.value!, connectionId: tab.storage?.root.id }) ?? undefined : undefined) : undefined} pane={pane.id} destinations={orderedPanes} canSplit={panes.length < MAX_DOCUMENT_PANES && paneTabs.length > 1} active={pane.activeTabId === tab.id} canMove={canMove} preview={pane.previewTabId === tab.id} onKeepOpen={() => usePanelTabStore.getState().keepTab(sessionId, tab.id)}
              onOpenWindow={tab.type === "workspace-page" ? undefined : onOpenTabWindow} onSelect={id => { selectTab(id); if (tab.type === "chat") onFocusChat?.(tab.sessionId); }} onClose={closeDocumentTab} onClosePane={closePaneTabs} onMove={moveToPane} onSplit={(id, split) => moveToPane(id, pane.id, split)} onDragChange={setDraggingTabId} />)}
          </PanelTabList>
        </PanelTabScroller>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("side_panel.new_tab")} title={t("side_panel.new_tab")}><Plus /></Button>} />
          <DropdownMenuContent align="start">
            {pageCatalog ? <>
              {pageCatalog.pages.filter(page => page.showInNewTab !== false).map(page => <DropdownMenuItem key={page.id} onClick={() => {
                const store = usePanelTabStore.getState();
                if (store.sessions[sessionId]?.tabs.some(tab => tab.id === page.id)) store.selectTab(sessionId, page.id);
                else store.openTab(sessionId, { id: page.id, type: page.type, label: page.label }, pane.id);
              }}>{page.icon}{page.label}</DropdownMenuItem>)}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => {
                  // The resizer reads defaultLayout on mount. Keep document hosts
                  // alive and ignore late measurements from the retired groups.
                  layoutGeneration.current++;
                  setLiveSizes({});
                  pageCatalog.onReset();
                }}><RotateCw />{pageCatalog.resetLabel}</DropdownMenuItem>
            </> : null}
            {(!pageCatalog || (client && workspaceId)) && <>
              {pageCatalog && <DropdownMenuSeparator />}
              {onNewChat && <DropdownMenuItem onClick={() => onNewChat(pane.id)}><MessageSquare /> {t("session.new_task")}</DropdownMenuItem>}
              {menu.pinned.map(item => <OpenItemEntry key={item.id} item={item} pinned onOpen={() => item.open({ pane: pane.id })} onTogglePin={() => pins.togglePin(item.id)} />)}
              {(menu.pages.length > 0 || renderProjectView) && <DropdownMenuSeparator />}
              {/* Everything else, pinnable to the top of this menu. */}
              {menu.pages.length > 0 && <DropdownMenuSub>
                <DropdownMenuSubTrigger><Ellipsis />{t("projects.more_apps")}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-60">
                  {menu.pages.map(item => <OpenItemEntry key={item.id} item={item} onOpen={() => item.open({ pane: pane.id })} onTogglePin={() => pins.togglePin(item.id)} />)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>}
              {renderProjectView && <DropdownMenuSub>
                {/* The member's own and their firm's apps, and previews not saved yet. */}
                <DropdownMenuSubTrigger><LayoutGrid />{t("apps.tab_menu")}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-60">
                  {tabApps.length === 0 && <DropdownMenuItem disabled>{t("apps.tab_menu_empty")}</DropdownMenuItem>}
                  {menu.apps.map(item => <OpenItemEntry key={item.id} item={item} onOpen={() => item.open({ pane: pane.id })} onTogglePin={() => pins.togglePin(item.id)} />)}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => navigate("/apps")}><Grid2x2Plus />{t("sidebar.app_store")}</DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>}
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ms-auto flex shrink-0 items-center" data-pane-strip-actions={pane.id} />
        {pane.id === controlsPane && workspaceControls}
      </div>
    </TabDropZone>;
  };
  const content = (pane: DocumentPaneState) => {
    const tab = tabs.find(tab => tab.id === pane.activeTabId);
    const relocating = draggingTab && draggingTab.pane !== pane.id && panes.find(source => source.id === draggingTab.pane)?.tabIds.length === 1;
    const sameLoneTab = draggingTab?.pane === pane.id && pane.tabIds.length === 1;
    return <TabDropZone workspaceId={projectId ?? workspaceId} onChatDrop={onDropChat} onProjectViewDrop={renderProjectView ? (view, pane, split) => dropProjectTab(projectViewTab(view, projectViewLabel(view)), pane, split) : undefined} onProjectItemDrop={renderProjectView ? dropProjectTab : undefined} pane={pane.id} dragging={draggingTab} edge={Boolean(tab) && !sameLoneTab} splitBlocked={panes.length >= MAX_DOCUMENT_PANES && !relocating} inset
      shieldFileDrops={tab?.type === "artifact" || tab?.type === "browser" || tab?.type === "wiki" || tab?.type === "app"}
      label={t("side_panel.drop_to_move_here")} onDrop={(id, split) => moveToPane(id, pane.id, split)} onFileDrop={client && workspaceId ? openFilesInViewer : undefined} className="flex min-h-0 flex-1 flex-col">
      {notice}
      {/* Keep editor toolbars in their own stacking context, below the drop overlay. */}
      {tab ? <div ref={destinationRef(pane.id)} className="isolate min-h-0 flex-1 overflow-hidden" /> : pageCatalog && !workspaceId ? <PanelEmptyState icon={<PanelsTopLeft />} title={t("side_panel.new_tab")} description={t("workspace.open_tab_hint")} /> : renderNewChat && workspaceVisible ? renderNewChat(pane.id) : <PanelEmpty
        onNewChat={onNewChat ? () => onNewChat(pane.id) : undefined}
        onOpenFile={client && workspaceId && !openingFile ? () => setFilePicker({ pane: pane.id }) : undefined}
        onOpenBrowser={isBrowserAvailable ? () => createTab(undefined, pane.id) : undefined}
      />}

    </TabDropZone>;
  };
  const renderLayout = (node: DocumentLayoutNode): React.ReactNode => {
    if (node.type === "pane") {
      const pane = panes.find(pane => pane.id === node.id);
      if (!pane) return null;
      return <div className="flex h-full min-h-0 min-w-0 flex-col" data-document-pane={pane.id}>
        {portaledHeader && topPaneIds.includes(pane.id) ? null : strip(pane)}
        {content(pane)}
      </div>;
    }
    return <ResizablePanelGroup key={`${generation}:${node.id}:${node.first.id}:${node.second.id}`} orientation={node.direction} defaultLayout={session.sizes[node.id]}
      onLayoutChange={next => { if (generation === layoutGeneration.current) setLiveSizes(current => ({ ...current, [node.id]: next })); }}
      onLayoutChanged={next => { if (generation === layoutGeneration.current) usePanelTabStore.getState().setPaneSizes(sessionId, node.id, next); }}>
      <ResizablePanel id={node.first.id} minSize="15%">{renderLayout(node.first)}</ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel id={node.second.id} minSize="15%">{renderLayout(node.second)}</ResizablePanel>
    </ResizablePanelGroup>;
  };
  const renderHeader = (node: DocumentLayoutNode): React.ReactNode => {
    if (node.type === "pane") {
      const pane = panes.find(pane => pane.id === node.id);
      return pane ? strip(pane, true) : null;
    }
    if (node.direction === "vertical") return renderHeader(node.first);
    const live = liveSizes[node.id];
    const sizes = live?.[node.first.id] !== undefined && live?.[node.second.id] !== undefined ? live : session.sizes[node.id];
    const first = sizes?.[node.first.id] ?? 50;
    return <div className="flex h-full min-w-0">
      <div className="h-full min-w-0" style={{ width: `${first}%` }}>{renderHeader(node.first)}</div>
      <div className="h-full min-w-0 border-l border-border/70" style={{ width: `${100 - first}%` }}>{renderHeader(node.second)}</div>
    </div>;
  };

  return <TooltipProvider delay={1000}>
    <div ref={viewerRef} data-viewer-drop-target data-document-layout="free" data-document-workspace-expanded={expanded} className={cn("flex h-full min-h-0 flex-col bg-background", expanded ? "fixed inset-0 z-40 mac:top-11" : "relative")}>
      <span className="sr-only" role="status">{tabNotice}</span>
      {expanded && <ExpandedDocumentBar label={t("side_panel.restore_workspace")} onRestore={() => setExpanded(false)} />}
      {filePicker && client && workspaceId && <WorkspaceFilePicker client={client} workspaceId={workspaceId} projectId={projectId ?? workspaceId} paneId={filePicker.pane} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace}
        onClose={() => setFilePicker(null)}
        onOpen={drop => { setFilePicker(null); void openFilesInViewer(drop, filePicker.pane, filePicker.edge); }}
        onOpenTab={tab => {
          setFilePicker(null);
          const store = usePanelTabStore.getState();
          if (!store.sessions[sessionId]?.panes.some(pane => pane.id === filePicker.pane)) { toast.error(t("side_panel.drop_target_closed")); return; }
          store.openTab(sessionId, tab, filePicker.pane, filePicker.edge);
        }} />}
      {openingFile && <div role="status" className="pointer-events-none absolute bottom-4 left-1/2 z-50 flex max-w-[90%] -translate-x-1/2 items-center gap-2 rounded-lg border bg-background px-3 py-2 text-xs shadow-sm">
        <Loader2 className="size-4 shrink-0 animate-spin" /><span className="truncate">{t("side_panel.opening_file", { name: openingFile })}</span>
      </div>}
      {portaledHeader && <PanelHeaderPortal target={portaledHeader}>{renderHeader(displayedTree)}</PanelHeaderPortal>}
      <div className="min-h-0 flex-1">{renderLayout(displayedTree)}</div>
      {[...(pageCatalog?.pages ?? []), ...tabs.filter(tab => tab.type !== "workspace-page")].flatMap((tab: PanelTabEntry) => {
        const page = pageCatalog?.pages.find(page => page.id === tab.id);
        const pane = panes.find(pane => pane.activeTabId === tab.id && (!singlePane || pane.id === displayedTree.id));
        if (!pane && !page && (!unified || !visited.has(tab.id))) return [];
        const visible = workspaceVisible && Boolean(pane);
        const active = visible && tab.id === focusedId;
        const focus = () => { setFocusedTabId(tab.id); if (tab.type === "chat") onFocusChat?.(tab.sessionId); };
        const body = tab.type === "workspace-page" ? (typeof page?.content === "function" ? page.content(visible) : page?.content) : tab.type === "artifact" ? <ArtifactPanel sessionId={sessionId} tab={tab} client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace} visible={visible} onClose={() => closeDocumentTab(tab)} />
          : tab.type === "view-draft" ? <React.Suspense fallback={<div role="status" className="p-6 text-sm text-muted-foreground">Preparing view…</div>}><ViewDraftPanel client={client} tab={tab} sessionId={sessionId} /></React.Suspense>
          : tab.type === "view" ? <React.Suspense fallback={<div role="status" className="p-6 text-sm text-muted-foreground">Loading view…</div>}><ViewPanel client={client} tab={tab} sessionId={sessionId} /></React.Suspense>
          : tab.type === "wiki" ? renderWikiTab?.(tab)
          : tab.type === "project-view" ? (tab.view === "back-office" ? renderBackOffice?.(tab, visible) : renderProjectView?.(tab.view, visible, tab.id))
          : tab.type === "chat" ? renderChat?.(tab.sessionId, active)
          : tab.type === "browser" ? <BrowserPanelContent tab={tab} visible={visible} onClose={() => closeDocumentTab(tab)} />
          : tab.type === "recording" ? <RecordingTranscriptPanel sessionId={sessionId} tab={tab} onClose={() => closeDocumentTab(tab)} />
          : tab.type === "requests" ? renderRequests?.(tab.query,visible)
          : tab.type === "app" ? (client ? <AppProjectTab client={client} scope={sessionId} tab={tab} project={projectId ? { id: workspaceId ?? projectId, name: projects?.find(project => project.id === projectId)?.name ?? "" } : null} /> : null)
          : tab.type === "task" ? <TaskPanel projects={projects} sessionId={sessionId} tab={tab} client={client} workspaceId={workspaceId} onClose={() => closeDocumentTab(tab)} />
          : tab.type === "review" && client && workspaceId ? <ProjectReviews client={client} workspaceId={workspaceId} projectName="" reviewId={tab.reviewId} onTitleChange={label => usePanelTabStore.getState().updateTabLabel(sessionId, tab.id, label)} onClose={() => closeDocumentTab(tab)} onOpenSession={id => onFocusChat?.(id)} />
          : tab.type === "workflow" ? <WorkflowEditorPanel id={tab.id} onClose={() => closeDocumentTab(tab)} />
          : tab.type === "workflow-resource" ? <WorkflowResourceEditorPanel id={tab.id} onClose={() => closeDocumentTab(tab)} /> : null;
        return [<DocumentPane key={`${workspaceId}:${sessionId}:${tab.id}`} destination={pane ? destinations[pane.id] ?? null : null}>
          <ControlActionScope active={tab.type === "artifact" ? visible && tab.id === controlDocumentId : active}><div className="flex h-full min-h-0 flex-col" onFocusCapture={focus} onPointerDownCapture={focus} onInputCapture={() => usePanelTabStore.getState().keepTab(sessionId, tab.id)}>
            {page && !workspaceId ? body : <PanelTabDestinationProvider destination={tabDestination ?? (unified ? { kind: "workspace", workspaceId: sessionId.slice(10), paneId: tab.type === "chat" ? undefined : pane?.id } : { kind: "evals" })}>{workspaceId ? <ViewHostProvider client={client} owner={{ kind: "workspace", id: workspaceId }}>{body}</ViewHostProvider> : body}</PanelTabDestinationProvider>}
          </div></ControlActionScope>
        </DocumentPane>];
      })}
    </div>
  </TooltipProvider>;
}

function PanelEmpty({ onNewChat, onOpenFile, onOpenBrowser }: {
  onNewChat?: () => void;
  onOpenFile?: () => void;
  onOpenBrowser?: () => void;
}) {
  return (
    <PanelEmptyState
      icon={<PanelsTopLeft />}
      title={t("side_panel.empty_title")}
      description={t("side_panel.empty_body")}
    >
      <div className="flex max-w-sm flex-wrap justify-center gap-2">
        {onNewChat && <Button size="sm" onClick={onNewChat}><MessageSquare />{t("session.new_task")}</Button>}
        {onOpenFile && <Button variant="outline" size="sm" onClick={onOpenFile}><FolderInput />{t("side_panel.files")}</Button>}
        {onOpenBrowser && <Button variant="outline" size="sm" onClick={onOpenBrowser}><Globe />{t("side_panel.browser")}</Button>}
      </div>
    </PanelEmptyState>
  );
}
