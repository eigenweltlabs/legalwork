import { useProjectFiles } from "../../workspace/project-file-context";
import { ProjectFileDropTarget } from "../../workspace/project-file-transfer";
import { ProjectLinkedFiles } from "../../workspace/project-linked-files";
/** @jsxImportSource react */
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { scopesOf } from "@legalwork/types/sync-events";
import { useLiveWatch } from "@/react-app/kernel/live-subscriptions";
import { onSyncPoke, refetchWhileShown, useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { getReactQueryClient } from "@/react-app/infra/query-client";
import { AlertCircle, Pin, ChevronRight, Eye, EyeOff, PanelRightClose, RotateCw, Search, X } from "lucide-react";

import type {
  LegalworkServerClient,
  LegalworkWorkspaceDirectoryEntry,
  LegalworkWorkspaceDirectoryList,
} from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, formatFileSize } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { DashboardIcon } from "@/react-app/design-system/dashboard-icon";
import { FileBrowserRow } from "@/react-app/design-system/file-browser-row";
import { PanelEmptyState, PanelHeader } from "@/react-app/design-system/panel-chrome";

import { filePinKey, useFilePins, type FilePin } from "./file-pins";
import { WorkspaceEntryMenu, WorkspaceUploadButton } from "./workspace-entry-menu";


import { ArtifactIcon } from "../artifacts/artifact-icon";
import { classifyOpenTarget } from "../artifacts/open-target";
import { preloadFileEditors } from "../artifacts/file-editor-preload";
import { projectFileDisplayName } from "../../workspace/project-note-title";
import { writeWorkspaceFileDrag } from "@/app/lib/workspace-file-drag";
import { t } from "@/i18n";
import { projectErrorMessage } from "../../workspace/project-errors";
import { ProjectFilesDropzone } from "../../workspace/project-files-dropzone";
import { FileSelectionProvider, useFileSelectionCollection, useHasFileSelection, type FileSelectionItem } from "../../workspace/file-selection";
import { useFilesRefreshInterval } from "../../workspace/files-refresh";
import { WorkspaceFileMoveTarget } from "../../workspace/workspace-file-move-target";
import { writeWorkspaceFileMove } from "@/app/lib/workspace-file-move";

type WorkspaceFilesPanelProps = {
  client: LegalworkServerClient | null;
  workspaceId: string | null;
  workspaceRoot: string;
  projectName?: string;
  headerTarget?: HTMLElement | null;
  isRemoteWorkspace: boolean;
  active: boolean;
  searchable?: boolean;
  uploadPlacement?: "header" | "footer";
  onOpenFile: (entry: LegalworkWorkspaceDirectoryEntry, permanent?: boolean) => void;
  onClose?: () => void;
  /** A level above the project folder, such as the list of all project folders. */
  parentCrumb?: { label: string; onSelect: () => void };
};

const SKELETON_ROW_WIDTHS = ["56%", "72%", "44%", "64%", "38%", "52%"];
/** One file or folder row (`FileBrowserRow`, h-9): fixed, so no row is measured (a layout read per row). */
const ROW_HEIGHT = 36;

// Remember the folder when navigating away from a workspace and back.
const lastPathByWorkspace = new Map<string, string>();

function workspaceDisplayName(workspaceRoot: string): string {
  const cleaned = workspaceRoot.trim().replace(/[/\\]+$/, "");
  const name = cleaned.split(/[/\\]/).filter(Boolean).pop();
  return name || "Workspace";
}

/** The folder that holds `path` ("" for a top-level entry). */
function parentFolder(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function WorkspaceFilesPanel(props: WorkspaceFilesPanelProps) {
  const hasSelection = useHasFileSelection();
  const files = useProjectFiles();
  const project = props.client && props.workspaceId ? files?.identify(props.client, props.workspaceId, { path: "_", name: "_" }) : null;
  React.useEffect(preloadFileEditors, []);
  const content = <WorkspaceFilesPanelContent key={`${props.client?.baseUrl}:${props.workspaceId}`} {...props} />;
  return hasSelection ? content : <FileSelectionProvider key={`${props.client?.baseUrl}:${props.workspaceId}`} scope={project?.projectId ?? ""} compact>{toolbar => <>{toolbar}{content}</>}</FileSelectionProvider>;
}

function WorkspaceFilesPanelContent({
  client,
  workspaceId,
  workspaceRoot,
  projectName,
  headerTarget,
  isRemoteWorkspace,
  active,
  searchable = false,
  uploadPlacement = "footer",
  onOpenFile,
  onClose,
  parentCrumb,
}: WorkspaceFilesPanelProps) {
  const scope = `${client?.baseUrl}:${workspaceId}`;
  const projectFiles = useProjectFiles();
  const projectId = client && workspaceId ? projectFiles?.identify(client, workspaceId, { path: "_", name: "_" })?.projectId : undefined;
  const pins = useFilePins().filter(pin => pin.workspaceId === workspaceId && pin.source === "local");
  const [path, setPath] = React.useState(() => (workspaceId ? lastPathByWorkspace.get(scope) ?? "" : ""));
  const [showHidden, setShowHidden] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [searchQuery, setSearchQuery] = React.useState("");
  // Documents are prepared for content search only when the user asks for it.
  const [prepare, setPrepare] = React.useState(false);
  React.useEffect(() => {
    // Search once typing pauses; a superseded search is cancelled through its signal.
    const timer = setTimeout(() => { setSearchQuery(query.trim()); setPrepare(false); }, 400);
    return () => clearTimeout(timer);
  }, [query]);
  const searching = searchable && Boolean(query.trim());
  const search = useQuery({
    queryKey: ["project-file-search", workspaceId, searchQuery, prepare, client?.baseUrl],
    queryFn: ({ signal }) => client!.searchContents(workspaceId!, "files", searchQuery, signal, { prepare }),
    enabled: Boolean(searchable && active && client && workspaceId && searchQuery),
    staleTime: 15_000,
    refetchInterval: current => prepare && current.state.data?.preparing ? 2_000 : false,
  });


  React.useEffect(() => {
    if (workspaceId) {
      lastPathByWorkspace.set(scope, path);
    }
  }, [path, workspaceId, scope]);
  const breadcrumbsRef = React.useRef<HTMLElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const headerRef = React.useRef<HTMLDivElement>(null);
  const entriesRef = React.useRef<HTMLDivElement>(null);
  const refreshInterval = useFilesRefreshInterval(client?.baseUrl, active);

  // The server watches this project's folder while the panel is shown and announces changes ("files").
  const watching = useLiveWatch(active && client && workspaceId ? { kind: "files", workspaceId } : null);
  const live = useSyncEventsLive(state => state.live);
  React.useEffect(() => {
    if (!active || !workspaceId) return;
    return onSyncPoke(poke => {
      const cache = getReactQueryClient();
      const files = scopesOf(poke, "files");
      const shown = files !== null && (files.length === 0 || files.some(scope => scope.workspaceId === workspaceId && (scope.path === undefined || scope.path === path || parentFolder(scope.path) === path)));
      // Reconnected: one catch-up read of what is shown.
      // Hidden window: read once when it is shown again, not on every change.
      const refetchType = refetchWhileShown();
      if (poke.resync || shown) void cache.invalidateQueries({ queryKey: ["workspace-files", workspaceId, path], refetchType });
      if (poke.resync || poke.views || shown) void cache.invalidateQueries({ queryKey: ["workspace-view-files", client?.baseUrl, workspaceId], refetchType });
    });
  }, [active, workspaceId, path, client?.baseUrl]);

  const { data, error, isError, isLoading, isFetching, refetch } = useQuery<LegalworkWorkspaceDirectoryList>({
    queryKey: ["workspace-files", workspaceId, path, client?.baseUrl] as const,
    queryFn: async () => {
      if (!client || !workspaceId) {
        throw new Error(t("workspace_files.not_connected"));
      }
      return client.listWorkspaceDirectory(workspaceId, path);
    },
    enabled: Boolean(active && client && workspaceId),
    staleTime: 15_000,
    // Agent scripts and external apps can add files without engine events: the server's
    // folder watch announces them. With the sync line but no working watch, poll the visible
    // folder every 10 s; without the line, at the files fallback interval.
    refetchInterval: !active || watching ? false : live ? 10_000 : refreshInterval,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });

  const savedViews = useQuery({
    queryKey: ["workspace-view-files", client?.baseUrl, workspaceId],
    queryFn: async () => {
      if (!client || !workspaceId) throw new Error("Connect to open reports");
      const wiki = (await client.listWikis()).items.find(item => item.workspaceId === workspaceId);
      return client.listViews(wiki ? { kind: "wiki", id: wiki.id } : { kind: "workspace", id: workspaceId });
    },
    enabled: Boolean(active && client && workspaceId && (data?.entries.some(entry => /\.view\.json$/i.test(entry.path)) || pins.some(pin => /\.view\.json$/i.test(pin.path)) || search.data?.items.some(item => item.path && /\.view\.json$/i.test(item.path)))),
    staleTime: 10_000, refetchInterval: active && !live ? 10_000 : false,
  });
  const viewFiles = React.useMemo(() => new Map((savedViews.data?.items ?? []).map(view => [view.path ?? `Views/${view.id}.view.json`, view])), [savedViews.data?.items]);

  const crumbs = React.useMemo(() => {
    const segments = path.split("/").filter(Boolean);
    return [
      { label: projectName || workspaceDisplayName(workspaceRoot), path: "" },
      ...segments.map((segment, index) => ({
        label: segment,
        path: segments.slice(0, index + 1).join("/"),
      })),
    ];
  }, [path, workspaceRoot, projectName]);

  const visibleEntries = React.useMemo(() => {
    const entries = data?.entries ?? [];
    return showHidden ? entries : entries.filter((entry) => !entry.name.startsWith("."));
  }, [data?.entries, showHidden]);

  const hiddenCount = (data?.entries.length ?? 0) - visibleEntries.length;
  const listing = !searching && !isLoading && !isError && visibleEntries.length > 0;

  // Only the rows in view are mounted; the list above them (linked and pinned
  // files) is measured once when it changes size, never per row.
  const [scrollMargin, setScrollMargin] = React.useState(0);
  React.useLayoutEffect(() => {
    const header = headerRef.current, entries = entriesRef.current;
    if (!listing || !header || !entries) return;
    const observer = new ResizeObserver(() => setScrollMargin(entries.offsetTop));
    observer.observe(header);
    setScrollMargin(entries.offsetTop);
    return () => observer.disconnect();
  }, [listing, path]);
  const virtualizer = useVirtualizer({
    count: listing ? visibleEntries.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 4,
    scrollMargin,
    getItemKey: index => visibleEntries[index]?.path ?? index,
  });

  // Selection, Select all and Shift ranges cover the whole folder, not only mounted rows.
  const openFileRef = React.useRef(onOpenFile);
  openFileRef.current = onOpenFile;
  const selectable = React.useMemo(() => !listing || !client || !workspaceId ? [] : visibleEntries.flatMap((entry): FileSelectionItem[] => {
    if (entry.kind !== "file") return [];
    const pin: FilePin = { workspaceId, source: "local", path: entry.path, name: entry.name };
    return [{
      key: filePinKey(pin), name: viewFiles.get(entry.path)?.title ?? entry.name, pin,
      source: projectFiles?.identify(client, workspaceId, entry) ?? undefined,
      file: { client, workspaceId, path: entry.path, isRemoteWorkspace },
      open: () => openFileRef.current(entry),
    }];
  }), [listing, client, workspaceId, visibleEntries, viewFiles, projectFiles, isRemoteWorkspace]);
  useFileSelectionCollection(selectable);

  // Deep paths overflow the breadcrumb bar; keep the current folder in view.
  React.useEffect(() => {
    breadcrumbsRef.current?.scrollTo({ left: breadcrumbsRef.current.scrollWidth });
  }, [path]);

  const navigateTo = React.useCallback((nextPath: string) => {
    setQuery("");
    setPath(nextPath);
    listRef.current?.scrollTo({ top: 0 });
  }, []);

  const renderEntry = (entry: LegalworkWorkspaceDirectoryEntry, pinned = false) => {
    const view = viewFiles.get(entry.path);
    const displayName = view?.title ?? (entry.kind === "file" ? projectFileDisplayName(entry.path, entry.name) : entry.name);
    return (
      <WorkspaceEntryMenu key={entry.path} client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace}
        view={view} folderPath={entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")))} entry={entry} onOpen={() => entry.kind === "dir" ? navigateTo(entry.path) : onOpenFile(entry)}
        onRefresh={() => void refetch()}>
      <FileBrowserRow
        data-project-folder={entry.kind === "dir" ? entry.path : undefined}
        draggable={entry.kind === "file" && Boolean(workspaceId)}
        onDragStart={(event) => {
          if (entry.kind !== "file" || !workspaceId) { event.preventDefault(); return; }
          writeWorkspaceFileDrag(event.dataTransfer, { workspaceId, path: entry.path, name: entry.name });
          if (client) projectFiles?.drag(event.dataTransfer, client, workspaceId, { path: entry.path, name: entry.name });
          if (client) writeWorkspaceFileMove(event.dataTransfer, { baseUrl: client.baseUrl, workspaceId, paths: [entry.path] });
        }}
        onClick={() => (entry.kind === "dir" ? navigateTo(entry.path) : onOpenFile(entry))}
        onDoubleClick={() => { if (entry.kind !== "dir") onOpenFile(entry, true); }}
        title={entry.path}
        className="data-[file-move-over]:bg-primary/10 data-[file-move-over]:ring-1 data-[file-move-over]:ring-primary/40"
        muted={entry.kind === "dir" && entry.empty === true}
        icon={entry.kind === "dir" ? <FolderIcon dashboard={entry.path === "Dashboards"} empty={entry.empty === true} /> : view?.mode === "dashboard" ? <span className="flex size-5 items-center justify-center"><DashboardIcon className="text-muted-foreground" /></span> : <ArtifactIcon type={classifyOpenTarget(entry.name, "file")} className="size-5" />}
        trailing={view ? <span className="shrink-0 text-[11px] text-muted-foreground">{t(view.mode === "dashboard" ? "views.dashboard" : "views.report")}</span> : entry.kind === "dir" ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" /> : entry.size !== undefined ? <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatFileSize(entry.size)}</span> : null}
      >
        <span className="block truncate">{displayName}</span>{pinned && entry.path.includes("/") && <span className="block truncate text-[10px] text-muted-foreground">{entry.path}</span>}
      </FileBrowserRow>
      </WorkspaceEntryMenu>
    );
  };

  return (
    <TooltipProvider delay={1000}>
      <WorkspaceFileMoveTarget client={client} workspaceId={workspaceId} isRemoteWorkspace={isRemoteWorkspace} folder={path}>
      <ProjectFileDropTarget projectId={projectId ?? ""} folder={path} className="flex h-full min-h-0 flex-1 flex-col">
      <ProjectFilesDropzone projectId={workspaceId ?? ""} workspaceId={workspaceId ?? ""} isRemoteWorkspace={isRemoteWorkspace || !client || !workspaceId} destinationPath={path}>
      <div className="flex h-full min-h-0 flex-col bg-background/90">
        <PanelHeader wrapActions headerTarget={headerTarget} title={t("workspace_files.files")}>
          {uploadPlacement === "header" && client && workspaceId && <WorkspaceUploadButton workspaceId={workspaceId} isRemoteWorkspace={isRemoteWorkspace} folderPath={path} compact />}
          <WorkspaceEntryMenu client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace}
            folderPath={path} onRefresh={() => void refetch()} toolbar />
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setShowHidden((value) => !value)}
                  aria-label={showHidden ? t("workspace_files.hide_hidden") : t("workspace_files.show_hidden")}
                  aria-pressed={showHidden}
                >
                  {showHidden ? <EyeOff /> : <Eye />}
                </Button>
              )}
            />
            <TooltipContent>{showHidden ? t("workspace_files.hide_hidden") : t("workspace_files.show_hidden")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void refetch()}
                  disabled={isFetching}
                  aria-label={t("workspace_files.refresh_folder")}
                >
                  <RotateCw className={cn(isFetching && "animate-spin")} />
                </Button>
              )}
            />
            <TooltipContent>{t("workspace_files.refresh_folder")}</TooltipContent>
          </Tooltip>
          {onClose ? <Tooltip>
            <TooltipTrigger
              render={(
                <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("workspace_files.close_panel")}>
                  <PanelRightClose />
                </Button>
              )}
            />
            <TooltipContent>{t("workspace_files.close_panel")}</TooltipContent>
          </Tooltip> : null}
        </PanelHeader>

        {searchable && <div className="shrink-0 border-b border-border/70 px-3 py-2"><div className="relative"><Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" /><input maxLength={512} className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-8 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/40" placeholder={t("project_browser.search_files")} aria-label={t("project_browser.search_files")} value={query} onChange={event => setQuery(event.target.value)} />{query && <Button variant="ghost" size="icon-xs" className="absolute right-1 top-1/2 -translate-y-1/2" onClick={() => setQuery("")} aria-label={t("legalmemory.clear_search")}><X className="size-3.5" /></Button>}</div></div>}
        <nav
          ref={breadcrumbsRef}
          aria-label={t("workspace_files.current_folder")}
          className="no-scrollbar flex h-(--lw-panel-toolbar-height) shrink-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap border-b border-border/70 bg-background/80 px-2.5 backdrop-blur-xl"
        >
          {parentCrumb && <><button type="button" onClick={parentCrumb.onSelect}
            className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">{parentCrumb.label}</button>
            <ChevronRight className="size-3 shrink-0 text-muted-foreground/50" /></>}
          {crumbs.map((crumb, index) => {
            const current = index === crumbs.length - 1;
            return (
              <React.Fragment key={crumb.path || "__workspace_root__"}>
                {index > 0 ? <ChevronRight className="size-3 shrink-0 text-muted-foreground/50" /> : null}
                <button
                  type="button"
                  data-project-folder={crumb.path}
                  onClick={() => navigateTo(crumb.path)}
                  disabled={current}
                  aria-current={current ? "location" : undefined}
                  className={cn(
                    "shrink-0 rounded-md px-1.5 py-1 text-xs transition-colors data-[file-move-over]:bg-primary/10 data-[file-move-over]:ring-1 data-[file-move-over]:ring-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    current
                      ? "font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {crumb.label}
                </button>
              </React.Fragment>
            );
          })}
        </nav>

        <WorkspaceEntryMenu client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace}
          folderPath={path} onRefresh={() => void refetch()} className="flex min-h-0 flex-1 flex-col" contextOnly>
        <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto p-2">
          <div ref={headerRef}>
          {client && workspaceId && projectId && <ProjectLinkedFiles client={client} workspaceId={workspaceId} projectId={projectId} folder={path} query={query} active={active} />}
          {!searching && pins.length > 0 && <section className="mb-3 border-b border-border/60 pb-3" aria-label={t("project_browser.pinned")}>
            <h3 className="flex items-center gap-2 px-2 py-2 text-xs font-medium text-muted-foreground"><Pin className="size-3.5" />{t("project_browser.pinned")}</h3>
            {pins.map(pin => renderEntry({ kind: "file", name: pin.name, path: pin.path }, true))}
          </section>}
          </div>
          {searching ? <div>
            {query.trim() !== searchQuery || search.isLoading ? <p role="status" className="p-3 text-sm text-muted-foreground">{t("project_browser.searching")}</p> : search.error ? <PanelEmptyState icon={<AlertCircle />} title={t("project_browser.search_failed")} description={projectErrorMessage(search.error)}><Button variant="outline" size="sm" onClick={() => void search.refetch()}>{t("workspace_files.try_again")}</Button></PanelEmptyState> : <>
              {search.data?.items.filter(item => item.path).map(item => {
                const filePath = item.path!;
                const view = viewFiles.get(filePath);
                const entry: LegalworkWorkspaceDirectoryEntry = { kind: "file", name: filePath.split("/").at(-1) || item.title, path: filePath, updatedAt: item.updatedAt };
                return <WorkspaceEntryMenu key={item.id} client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} isRemoteWorkspace={isRemoteWorkspace}
                  view={view} folderPath={filePath.slice(0, Math.max(0, filePath.lastIndexOf("/")))} entry={entry} onOpen={() => onOpenFile(entry)} onRefresh={() => void search.refetch()}>
                  <button className="flex w-full items-start gap-3 rounded-lg p-3 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" draggable onDragStart={event => { if (workspaceId) { writeWorkspaceFileDrag(event.dataTransfer, { workspaceId, path: filePath, name: entry.name }); if (client) projectFiles?.drag(event.dataTransfer, client, workspaceId, { path: filePath, name: entry.name }); if (client) writeWorkspaceFileMove(event.dataTransfer, { baseUrl: client.baseUrl, workspaceId, paths: [filePath] }); } }} onClick={() => onOpenFile(entry)}>
                    {view?.mode === "dashboard" ? <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center"><DashboardIcon className="text-muted-foreground" /></span> : <ArtifactIcon type={classifyOpenTarget(filePath, "file")} className="mt-0.5 size-5 shrink-0" />}<span className="min-w-0"><span className="block truncate text-sm font-medium">{view?.title ?? item.title}</span><span className="mt-0.5 block truncate text-xs text-muted-foreground">{filePath}</span>{item.excerpt && <span className="mt-1 line-clamp-2 text-xs text-muted-foreground">{item.excerpt}</span>}</span>
                  </button>
                </WorkspaceEntryMenu>;
              })}
              {!search.data?.items.length && <PanelEmptyState icon={<Search />} title={t("project_browser.no_matches")} description={t("project_browser.try_search")} />}
              {(search.data?.limited || search.data?.skipped || search.data?.preparing || search.data?.incomplete) ? <p role="status" className="p-3 text-xs text-muted-foreground">{search.data?.preparing ? `${t("content_search.preparing", { count: search.data.preparing })}${search.data.preparingHeld ? ` ${search.data.preparingHeld.state === "paused" ? t("content_search.preparing_paused") : search.data.preparingHeld.waitingFor ? t("content_search.preparing_waiting_for", { name: search.data.preparingHeld.waitingFor }) : t("content_search.preparing_waiting")}` : ""}` : t("project_browser.partial_search")}</p> : null}
              {search.data?.unprepared ? <div role="status" className="flex items-center justify-between gap-2 p-3 text-xs text-muted-foreground"><span>{t("project_browser.name_only", { count: search.data.unprepared })}</span><Button variant="outline" size="sm" onClick={() => setPrepare(true)}>{t("project_browser.prepare_documents")}</Button></div> : null}
            </>}
          </div> : isLoading ? (
            <div className="space-y-0.5">
              {SKELETON_ROW_WIDTHS.map((width, index) => (
                <div key={index} className="flex items-center gap-2.5 px-2.5 py-2">
                  <Skeleton className="size-5 shrink-0 rounded-md" />
                  <Skeleton className="h-3.5 rounded" style={{ width }} />
                </div>
              ))}
            </div>
          ) : isError ? (
            <PanelEmptyState
              icon={<AlertCircle />}
              title={t("workspace_files.open_failed_title")}
              description={projectErrorMessage(error)}
            >
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                {t("workspace_files.try_again")}
              </Button>
            </PanelEmptyState>
          ) : visibleEntries.length === 0 ? (
            <PanelEmptyState icon={<FolderIcon open />} title={t("workspace_files.empty_title")} description={t("workspace_files.empty_body")}>
              {hiddenCount > 0 ? (
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  onClick={() => setShowHidden(true)}
                >
                  {t("workspace_files.show_hidden_count", { count: hiddenCount })}
                </button>
              ) : null}
            </PanelEmptyState>
          ) : (
            <>
              <div ref={entriesRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map(item => {
                  const entry = visibleEntries[item.index];
                  return entry ? <div key={item.key} data-index={item.index} className="absolute left-0 top-0 w-full overflow-hidden" style={{ height: ROW_HEIGHT, transform: `translateY(${item.start - scrollMargin}px)` }}>
                    {renderEntry(entry)}
                  </div> : null;
                })}
              </div>
              {data?.truncated ? (
                <p className="px-2.5 py-2 text-center text-[11px] text-muted-foreground/70">
                  {t("workspace_files.more_entries")}
                </p>
              ) : null}
              {!showHidden && hiddenCount > 0 ? (
                <button
                  type="button"
                  className="w-full rounded-md px-2.5 py-2 text-center text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  onClick={() => setShowHidden(true)}
                >
                  {t("workspace_files.show_hidden_count", { count: hiddenCount })}
                </button>
              ) : null}
            </>
          )}
        </div>
        </WorkspaceEntryMenu>
        {uploadPlacement === "footer" && client && workspaceId && <WorkspaceUploadButton workspaceId={workspaceId} isRemoteWorkspace={isRemoteWorkspace} folderPath={path} />}
      </div>
      </ProjectFilesDropzone>
      </ProjectFileDropTarget>
      </WorkspaceFileMoveTarget>
    </TooltipProvider>
  );
}
