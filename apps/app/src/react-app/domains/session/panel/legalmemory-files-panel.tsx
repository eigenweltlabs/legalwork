import { useProjectFiles } from "../../workspace/project-file-context";
import { useFileSelectionCollection, type FileSelectionItem } from "../../workspace/file-selection";
/** @jsxImportSource react */
import { StorageDriveTree } from "./storage-drive-tree";
import { StorageDriveSearch } from "./storage-drive-search";
import type { StorageEntry, StorageRoot } from "@legalwork/types/file-storage";
import { STORAGE_CHANGED_EVENT } from "../../settings/pages/storage-providers";
import { MemoryDriveIcon } from "./memory-drive-icon";
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertCircle, Pin, ChevronRight, HardDrive, Loader2, PanelRightClose, RotateCw, Search, X } from "lucide-react";

import { writeLegalMemoryFileDrag, writeLegalMemoryFolderDrag } from "@/app/lib/legalmemory-file";
import { LEGALMEMORY_CONNECTION_CHANGED_EVENT } from "@/app/lib/legalmemory-connection";
import {
  LegalworkServerError,
  isLoopbackLegalworkServerUrl,
  type LegalMemoryTreeFile,
  type LegalMemoryTreeFolder,
  type LegalMemoryTreePage,
  type LegalMemoryTreeRoot,
  type LegalworkServerClient,
} from "@/app/lib/legalwork-server";
import { FileEntryActions } from "./file-entry-actions";
import { StorageEntryMenu } from "./storage-entry-menu";
import { filePinKey, toggleFilePin, useFilePins, type FilePin } from "./file-pins";
import { writeStorageEntryDrag } from "@/app/lib/storage-entry-drag";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, formatFileSize } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { PanelEmptyState, PanelHeader } from "@/react-app/design-system/panel-chrome";

import { ArtifactIcon } from "../artifacts/artifact-icon";
import { classifyOpenTarget } from "../artifacts/open-target";
import { t } from "@/i18n";

const PAGE_SIZE = 200;
const ROW_HEIGHT = 36;

type FolderState = {
  status: "idle" | "loading" | "error";
  folders: LegalMemoryTreeFolder[];
  files: LegalMemoryTreeFile[];
  total: number;
  error?: string;
};

type TreeRow =
  | { kind: "root"; key: string; depth: number; root: LegalMemoryTreeRoot; open: boolean; empty: boolean }
  | { kind: "folder"; key: string; depth: number; sourceId: string; folder: LegalMemoryTreeFolder; open: boolean; empty: boolean }
  | { kind: "file"; key: string; depth: number; file: LegalMemoryTreeFile; searchResult: boolean }
  | { kind: "more"; key: string; depth: number; sourceId: string; path: string; loaded: number; remaining: number }
  | { kind: "status"; key: string; depth: number; label: string; spinning?: boolean };

type LegalMemoryFilesPanelProps = {
  client: LegalworkServerClient | null;
  workspaceId: string | null;
  headerTarget?: HTMLElement | null;
  onOpenFile: (file: LegalMemoryTreeFile) => Promise<void> | void;
  onOpenStorageFile: (root: StorageRoot, file: StorageEntry) => void;
  onConnectStorage?: () => void;
  onClose?: () => void;
  title?: string;
};

const folderKey = (sourceId: string, path: string) => `${sourceId}:${path}`;

export function LegalMemoryFilesPanel(props: LegalMemoryFilesPanelProps) {
  return <LegalMemoryFilesPanelContent key={`${props.client?.baseUrl}:${props.workspaceId}`} {...props} />;
}

function LegalMemoryFilesPanelContent({
  client,
  workspaceId,
  headerTarget,
  onOpenFile,
  onOpenStorageFile,
  onConnectStorage,
  onClose,
  title,
}: LegalMemoryFilesPanelProps) {
  const storageQueryClient = useQueryClient();
  const [storageRevision, setStorageRevision] = React.useState(0);
  const [openFolders, setOpenFolders] = React.useState<Set<string>>(new Set());
  const [folders, setFolders] = React.useState<Map<string, FolderState>>(new Map());
  const [query, setQuery] = React.useState("");
  const [searchQuery, setSearchQuery] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [openingId, setOpeningId] = React.useState<string | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const foldersRef = React.useRef(folders);
  foldersRef.current = folders;
  const openFoldersRef = React.useRef(openFolders);
  openFoldersRef.current = openFolders;

  React.useEffect(() => {
    const resetDisconnectedTree = () => {
      setOpenFolders(new Set());
      setFolders(new Map());
      setQuery("");
      setSearchQuery("");
      setSelectedId(null);
      setOpeningId(null);
    };

    window.addEventListener(LEGALMEMORY_CONNECTION_CHANGED_EVENT, resetDisconnectedTree);
    return () => window.removeEventListener(LEGALMEMORY_CONNECTION_CHANGED_EVENT, resetDisconnectedTree);
  }, []);

  const projectFiles = useProjectFiles();
  const pins = useFilePins().filter(pin => pin.workspaceId === workspaceId && pin.source !== "local" && pin.source !== "project-link");
  const storageRoots = useQuery({
    queryKey: ["storage-roots", workspaceId, client?.baseUrl],
    queryFn: () => client!.storageRoots(workspaceId!),
    // Internet-offline does not make the desktop's loopback server unreachable.
    networkMode: client && isLoopbackLegalworkServerUrl(client.baseUrl) ? "always" : "online",
    enabled: Boolean(client && workspaceId),
    // The firm's storage connections change through hub/policy rounds, which are announced (kernel/sync-events.ts).
    refetchInterval: () => useSyncEventsLive.getState().live ? 5 * 60_000 : 30_000,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  React.useEffect(() => {
    const refreshStorage = () => {
      setStorageRevision((value) => value + 1);
      void storageRoots.refetch();
      void storageQueryClient.invalidateQueries({ queryKey: ["storage-children", workspaceId] });
    };
    window.addEventListener(STORAGE_CHANGED_EVENT, refreshStorage);
    return () => window.removeEventListener(STORAGE_CHANGED_EVENT, refreshStorage);
  }, [storageRoots.refetch, storageQueryClient, workspaceId]);
  const allStorageRoots = storageRoots.data?.roots ?? [];
  const unavailableStorageRoots = storageRoots.data?.unavailableRoots ?? [];
  // Linked folders scope the agent's tools; don't duplicate their source tree or search results.
  const browserRoots = allStorageRoots.filter((root) => !root.sourceConnectionId || !allStorageRoots.some((source) => source.id === root.sourceConnectionId));
  const storageCatalogRevision = JSON.stringify(browserRoots.map((root) => [root.id, root.revision, root.writable]));
  const storageRefreshKey = `${storageRevision}:${storageCatalogRevision}`;
  const hasStorage = browserRoots.length > 0 || unavailableStorageRoots.length > 0;

  const rootsQuery = useQuery({
    queryKey: ["legalmemory-tree-roots", workspaceId, client?.baseUrl] as const,
    queryFn: async () => {
      if (!client || !workspaceId) throw new Error(t("legalmemory.workspace_not_connected"));
      return client.legalMemoryTreeRoots(workspaceId);
    },
    enabled: Boolean(client && workspaceId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: (count, error) => !(error instanceof LegalworkServerError && error.code === "legalmemory_not_configured") && count < 2,
  });

  React.useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(query.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const search = useQuery({
    queryKey: ["legalmemory-tree-search", workspaceId, searchQuery, client?.baseUrl] as const,
    queryFn: async () => {
      if (!client || !workspaceId) throw new Error(t("legalmemory.workspace_not_connected"));
      return client.legalMemoryTreeSearch(workspaceId, { query: searchQuery, limit: 100 });
    },
    enabled: Boolean(client && workspaceId && searchQuery && rootsQuery.data?.roots.length),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const loadPage = React.useCallback(async (sourceId: string, path: string, offset: number) => {
    if (!client || !workspaceId) return;
    const key = folderKey(sourceId, path);
    setFolders((current) => {
      const next = new Map(current);
      const existing = next.get(key);
      next.set(key, {
        status: "loading",
        folders: existing?.folders ?? [],
        files: existing?.files ?? [],
        total: existing?.total ?? 0,
      });
      return next;
    });
    try {
      const page: LegalMemoryTreePage = await client.legalMemoryTreeChildren(workspaceId, {
        source_id: sourceId,
        path: path || undefined,
        offset,
        limit: PAGE_SIZE,
      });
      setFolders((current) => {
        const next = new Map(current);
        const existing = next.get(key);
        const files = offset > 0 ? [...(existing?.files ?? []), ...page.files] : page.files;
        next.set(key, {
          status: "idle",
          folders: page.folders,
          files,
          total: page.pagination.total,
        });
        return next;
      });
    } catch (error) {
      setFolders((current) => {
        const next = new Map(current);
        const existing = next.get(key);
        next.set(key, {
          status: "error",
          folders: existing?.folders ?? [],
          files: existing?.files ?? [],
          total: existing?.total ?? 0,
          error: error instanceof Error ? error.message : t("legalmemory.folder_listing_failed"),
        });
        return next;
      });
    }
  }, [client, workspaceId]);

  const toggleFolder = React.useCallback((sourceId: string, path: string) => {
    const key = folderKey(sourceId, path);
    const wasOpen = openFoldersRef.current.has(key);
    setOpenFolders((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    if (!wasOpen && !foldersRef.current.has(key)) void loadPage(sourceId, path, 0);
  }, [loadPage]);

  const rows = React.useMemo<TreeRow[]>(() => {
    if (searchQuery) {
      if (search.isLoading || search.isFetching) {
        return [{ kind: "status", key: "search-loading", depth: 0, label: t("legalmemory.searching"), spinning: true }];
      }
      if (search.isError) {
        return [{ kind: "status", key: "search-error", depth: 0, label: search.error instanceof Error ? search.error.message : t("legalmemory.search_failed") }];
      }
      const files = search.data?.files ?? [];
      if (!files.length) return [{ kind: "status", key: "search-empty", depth: 0, label: t("legalmemory.no_matches") }];
      return files.map((file) => ({
        kind: "file",
        key: `${file.source_id}:${file.source_object_id}`,
        depth: 0,
        file,
        searchResult: true,
      }));
    }

    const roots = rootsQuery.data?.roots ?? [];
    const next: TreeRow[] = [];
    const isEmpty = (key: string) => {
      const state = folders.get(key);
      return state?.status === "idle" && state.total === 0 && state.files.length === 0 && state.folders.length === 0;
    };
    const walk = (sourceId: string, path: string, depth: number) => {
      const key = folderKey(sourceId, path);
      const state = folders.get(key);
      if (!state) {
        next.push({ kind: "status", key: `${key}:loading`, depth, label: "Loading…", spinning: true });
        return;
      }
      if (state.status === "error") {
        next.push({ kind: "status", key: `${key}:error`, depth, label: state.error ?? t("legalmemory.folder_listing_failed") });
        return;
      }
      if (state.status === "loading" && state.folders.length === 0 && state.files.length === 0) {
        next.push({ kind: "status", key: `${key}:loading`, depth, label: "Loading…", spinning: true });
        return;
      }
      for (const folder of state.folders) {
        const childKey = folderKey(sourceId, folder.path);
        const isOpen = openFolders.has(childKey);
        next.push({ kind: "folder", key: childKey, depth, sourceId, folder, open: isOpen, empty: isEmpty(childKey) });
        if (isOpen) walk(sourceId, folder.path, depth + 1);
      }
      for (const file of state.files) {
        next.push({ kind: "file", key: file.source_object_id, depth, file, searchResult: false });
      }
      if (state.status === "loading") {
        next.push({ kind: "status", key: `${key}:paging`, depth, label: "Loading…", spinning: true });
      } else if (state.files.length < state.total) {
        next.push({
          kind: "more",
          key: `${key}:more`,
          depth,
          sourceId,
          path,
          loaded: state.files.length,
          remaining: state.total - state.files.length,
        });
      }
    };

    for (const root of roots) {
      const key = folderKey(root.source_id, "");
      const isOpen = openFolders.has(key);
      next.push({ kind: "root", key, depth: 0, root, open: isOpen, empty: isEmpty(key) });
      if (isOpen) walk(root.source_id, "", 1);
    }
    return next;
  }, [folders, openFolders, rootsQuery.data?.roots, search.data?.files, search.error, search.isError, search.isFetching, search.isLoading, searchQuery]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const openFile = React.useCallback((file: LegalMemoryTreeFile) => {
    if (openingId) return;
    setOpeningId(file.source_object_id);
    void Promise.resolve()
      .then(() => onOpenFile(file))
      .then(() => setSelectedId(file.source_object_id))
      .catch(() => undefined)
      .finally(() => setOpeningId(null));
  }, [onOpenFile, openingId]);

  const selectableFiles = React.useMemo(() => rows.flatMap((row): FileSelectionItem[] => {
    if (row.kind !== "file" || !workspaceId) return [];
    const pin: FilePin = { workspaceId, source: `memory:${row.file.source_id}`, path: row.file.source_object_id, name: row.file.name, memory: row.file };
    return [{ key: filePinKey(pin), name: row.file.name, pin, open: () => openFile(row.file) }];
  }), [rows, workspaceId, openFile]);
  useFileSelectionCollection(selectableFiles);

  const refresh = React.useCallback(() => {
    for (const row of rows) {
      if (row.kind === "root" && row.open) void loadPage(row.root.source_id, "", 0);
      if (row.kind === "folder" && row.open) void loadPage(row.sourceId, row.folder.path, 0);
    }
    setStorageRevision((value) => value + 1);
    void storageQueryClient.invalidateQueries({ queryKey: ["storage-children", workspaceId] });
    void storageRoots.refetch();
    void rootsQuery.refetch();
    if (searchQuery && rootsQuery.data?.roots.length) void search.refetch();
  }, [rootsQuery, search, searchQuery, storageRoots, storageQueryClient, workspaceId, rows, loadPage]);

  const roots = rootsQuery.data?.roots ?? [];
  const totalFiles = roots.reduce((sum, root) => sum + root.files, 0);
  const totalsKnown = roots.every((root) => !root.source_id.startsWith("__legalmemory_mcp__:"));
  const initialLoading = rootsQuery.isLoading && !rootsQuery.data;
  const initialError = rootsQuery.isError && !rootsQuery.data;
  const notConfigured = rootsQuery.error instanceof LegalworkServerError
    && rootsQuery.error.code === "legalmemory_not_configured";

  return (
    <TooltipProvider delay={800}>
      <aside aria-label={title ?? t("sidebar.memory_drive")} className="flex h-full w-full min-w-0 flex-col bg-background/90 backdrop-blur-xl">
        <PanelHeader headerTarget={headerTarget} title={title ?? t("sidebar.memory_drive")} icon={<MemoryDriveIcon />} meta={!hasStorage && rootsQuery.data && totalsKnown ? totalFiles.toLocaleString() : undefined}>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon-sm" onClick={refresh} aria-label={t(title ? "project_browser.refresh_connected" : "legalmemory.refresh_drive")} />}>
              <RotateCw className={cn("size-3.5", (rootsQuery.isFetching || search.isFetching) && "animate-spin")} />
            </TooltipTrigger>
            <TooltipContent>Refresh</TooltipContent>
          </Tooltip>
          {onClose && <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("legalmemory.close_drive")} />}>
              <PanelRightClose className="size-4" />
            </TooltipTrigger>
            <TooltipContent>Close</TooltipContent>
          </Tooltip>}
        </PanelHeader>

        {!notConfigured || hasStorage ? <div className="flex h-(--lw-panel-toolbar-height) shrink-0 items-center border-b border-border/70 bg-background/80 px-3 backdrop-blur-xl">
          <div className="relative w-full">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              maxLength={512}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={t("legalmemory.search_placeholder")}
              aria-label={t(title ? "project_browser.search_connected" : "legalmemory.search_aria")}
              className="h-8 w-full rounded-lg border border-input/80 bg-background/90 pl-8 pr-8 text-[13px] text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground focus:border-ring/50 focus:ring-2 focus:ring-ring/15"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={t("legalmemory.clear_search")}
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div> : null}

        {!query.trim() && pins.length > 0 && <section className="max-h-[35%] shrink-0 overflow-y-auto border-b border-border/60 px-2 pb-2" aria-label={t("project_browser.pinned")}>
          <h3 className="flex items-center gap-2 px-2 py-2 text-xs font-medium text-muted-foreground"><Pin className="size-3.5" />{t("project_browser.pinned")}</h3>
          {pins.map(pin => {
            if (pin.memory) return <LegalMemoryTreeRow key={filePinKey(pin)} workspaceId={workspaceId} row={{ kind: "file", key: filePinKey(pin), depth: 0, file: pin.memory, searchResult: true }} selectedId={selectedId} openingId={openingId} onToggle={toggleFolder} onOpen={openFile} onLoadMore={loadPage} />;
            const root = allStorageRoots.find(root => root.id === pin.source);
            if (!root || !client || !workspaceId) return <div key={filePinKey(pin)} className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"><span className="min-w-0 flex-1 truncate">{pin.name} · {t("project_browser.file_unavailable")}</span><Button size="icon-sm" variant="ghost" aria-label={t("project_browser.unpin", { name: pin.name })} onClick={() => toggleFilePin(pin)}><Pin className="size-3.5 fill-current" /></Button></div>;
            const file: StorageEntry = { name: pin.name, path: pin.path, kind: "file", size: null, modifiedAt: null };
            return <StorageEntryMenu key={filePinKey(pin)} client={client} workspaceId={workspaceId} root={root} file={file} onOpen={() => onOpenStorageFile(root, file)}>
              <button className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" draggable onDragStart={event => { writeStorageEntryDrag(event.dataTransfer, workspaceId, root, file); projectFiles?.drag(event.dataTransfer, client, workspaceId, { path: file.path, name: file.name, connectionId: root.id }); }} onClick={() => onOpenStorageFile(root, file)} title={`${root.name} / ${file.path}`}><ArtifactIcon type={classifyOpenTarget(file.name, "file")} className="size-5 shrink-0" /><span className="min-w-0 flex-1"><span className="block truncate">{file.name}</span><span className="block truncate text-[10px] text-muted-foreground">{root.name} / {file.path}</span></span></button>
            </StorageEntryMenu>;
          })}
        </section>}

        {client && workspaceId && (hasStorage || storageRoots.data?.teamError) ? (
          <div className={cn("min-h-0 overflow-y-auto", rootsQuery.data?.roots.length ? "max-h-[60%] shrink-0 border-b border-border/50" : "flex-1")}>
            {browserRoots.length > 0 ? <>
              {searchQuery ? <StorageDriveSearch key={`${workspaceId}:${searchQuery}:${storageRefreshKey}`} client={client} workspaceId={workspaceId} roots={browserRoots} query={searchQuery} refreshKey={storageRefreshKey} onOpenFile={onOpenStorageFile} onConnectStorage={onConnectStorage} /> : null}
              <div hidden={Boolean(searchQuery)}>
                <StorageDriveTree key={workspaceId} client={client} workspaceId={workspaceId} roots={browserRoots} onOpenFile={onOpenStorageFile} onConnectStorage={onConnectStorage} />
              </div>
            </> : null}
            {unavailableStorageRoots.map(root => (
              <div key={root.id} role="status" aria-disabled="true" className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground" title={storageRoots.data?.teamError}>
                <HardDrive className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{root.name}</span>
                <span>{t("project_browser.file_unavailable")}</span>
              </div>
            ))}
            {storageRoots.data?.teamError ? <p role="alert" className="px-4 py-2 text-xs text-destructive">{storageRoots.data.teamError}</p> : null}
          </div>
        ) : null}
        {storageRoots.isError ? <div role="alert" className="px-4 py-2 text-xs text-destructive">{storageRoots.error.message}<Button variant="ghost" size="sm" onClick={() => void storageRoots.refetch()}>{t("storage.retry")}</Button></div> : null}
        {storageRoots.isLoading && !hasStorage ? <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />{t("storage.loading")}</div> : null}

        {notConfigured && hasStorage ? null : notConfigured ? (
          <PanelEmptyState icon={<HardDrive />} title={t("storage.connect_title")} description={t("storage.connect_description")}>
            {onConnectStorage ? (
              <Button variant="outline" size="sm" onClick={onConnectStorage}>{t("storage.connect_title")}</Button>
            ) : null}
          </PanelEmptyState>
        ) : initialLoading ? (
          <div className="space-y-1 p-3">
            {["62%", "78%", "51%", "70%", "45%", "66%"].map((width, index) => (
              <div key={index} className="flex h-9 items-center gap-2">
                <Skeleton className="size-5 rounded-md" />
                <Skeleton className="h-3.5 rounded" style={{ width }} />
              </div>
            ))}
          </div>
        ) : initialError && hasStorage ? <p role="alert" className="px-4 py-2 text-xs text-destructive">{rootsQuery.error instanceof Error ? rootsQuery.error.message : t("legalmemory.load_failed")}</p> : initialError ? (
          <PanelEmptyState icon={<AlertCircle />} title={t("legalmemory.unable_to_open")} description={rootsQuery.error instanceof Error ? rootsQuery.error.message : t("legalmemory.load_failed")}>
            <Button variant="outline" size="sm" onClick={() => void rootsQuery.refetch()}>{t("legalmemory.try_again")}</Button>
          </PanelEmptyState>
        ) : roots.length === 0 && hasStorage ? null : roots.length === 0 && !searchQuery ? (
          <PanelEmptyState icon={<FolderIcon open />} title={t("legalmemory.empty_title")} description={t("legalmemory.empty_body")} />
        ) : (
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto px-2 py-2">
            {searchQuery && hasStorage ? <h3 className="px-2 py-2 text-xs font-medium text-muted-foreground">LegalMemory</h3> : null}
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const row = rows[item.index];
                if (!row) return null;
                return (
                  <div
                    key={item.key}
                    ref={virtualizer.measureElement}
                    data-index={item.index}
                    className="absolute left-0 top-0 w-full"
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    <LegalMemoryTreeRow
                      workspaceId={workspaceId}
                      row={row}
                      selectedId={selectedId}
                      openingId={openingId}
                      onToggle={toggleFolder}
                      onOpen={openFile}
                      onLoadMore={loadPage}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </aside>
    </TooltipProvider>
  );
}

function LegalMemoryTreeRow({
  workspaceId,
  row,
  selectedId,
  openingId,
  onToggle,
  onOpen,
  onLoadMore,
}: {
  workspaceId: string | null;
  row: TreeRow;
  selectedId: string | null;
  openingId: string | null;
  onToggle: (sourceId: string, path: string) => void;
  onOpen: (file: LegalMemoryTreeFile) => void;
  onLoadMore: (sourceId: string, path: string, offset: number) => void;
}) {
  const inset = { paddingLeft: 6 + row.depth * 15 };
  if (row.kind === "status") {
    return (
      <div style={inset} className="flex min-h-9 items-center gap-2 pr-3 text-xs text-muted-foreground">
        {row.spinning ? <Loader2 className="size-3 animate-spin" /> : <AlertCircle className="size-3" />}
        <span className="truncate">{row.label}</span>
      </div>
    );
  }
  if (row.kind === "more") {
    return (
      <button
        type="button"
        style={inset}
        onClick={() => onLoadMore(row.sourceId, row.path, row.loaded)}
        className="flex min-h-9 w-full items-center rounded-lg pr-3 text-left text-xs text-muted-foreground underline-offset-4 hover:bg-muted/60 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        Show {Math.min(PAGE_SIZE, row.remaining).toLocaleString()} more
      </button>
    );
  }
  if (row.kind === "root") {
    return (
      <MemoryEntryMenu onOpen={() => { if (!row.open) onToggle(row.root.source_id, ""); }} onRefresh={() => onLoadMore(row.root.source_id, "", 0)} name={row.root.display_name}>
      <button
        type="button"
        style={inset}
        aria-expanded={row.open}
        onClick={() => onToggle(row.root.source_id, "")}
        className="group flex min-h-9 w-full items-center gap-1.5 rounded-lg pr-2 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", row.open && "rotate-90")} />
        <FolderIcon open={row.open} empty={row.empty} />
        <span className={cn("min-w-0 flex-1 truncate text-[13px] font-medium", row.empty ? "text-muted-foreground" : "text-foreground")}>{row.root.display_name}</span>
        {!row.root.source_id.startsWith("__legalmemory_mcp__:") ? (
          <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{row.root.files.toLocaleString()}</span>
        ) : null}
      </button>
      </MemoryEntryMenu>
    );
  }
  if (row.kind === "folder") {
    return (
      <MemoryEntryMenu onOpen={() => { if (!row.open) onToggle(row.sourceId, row.folder.path); }} onRefresh={() => onLoadMore(row.sourceId, row.folder.path, 0)} name={row.folder.name}>
      <button
        type="button"
        draggable
        style={inset}
        aria-expanded={row.open}
        onDragStart={(event) => writeLegalMemoryFolderDrag(event.dataTransfer, row.sourceId, row.folder)}
        onClick={() => onToggle(row.sourceId, row.folder.path)}
        title={row.folder.path}
        className="group flex min-h-9 w-full items-center gap-1.5 rounded-lg pr-2 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", row.open && "rotate-90")} />
        <FolderIcon open={row.open} empty={row.empty} />
        <span className={cn("min-w-0 flex-1 truncate text-[13px]", row.empty ? "text-muted-foreground" : "text-foreground")}>{row.folder.name}</span>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">{row.folder.files.toLocaleString()}</span>
      </button>
      </MemoryEntryMenu>
    );
  }

  const selected = selectedId === row.file.source_object_id;
  const opening = openingId === row.file.source_object_id;
  return (
    <MemoryEntryMenu onOpen={() => onOpen(row.file)} name={row.file.name} pin={workspaceId ? { workspaceId, source: `memory:${row.file.source_id}`, path: row.file.source_object_id, name: row.file.name, memory: row.file } : undefined}>
    <button
      type="button"
      draggable
      style={inset}
      onDragStart={(event) => writeLegalMemoryFileDrag(event.dataTransfer, row.file)}
      onClick={() => onOpen(row.file)}
      title={row.file.path}
      aria-pressed={selected}
      className={cn(
        "group relative flex min-h-9 w-full items-center gap-2 rounded-lg border border-transparent pr-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
        selected ? "border-border bg-muted/80" : "hover:bg-muted/60 focus-visible:bg-muted/60",
      )}
    >
      <span className="ml-[15px] flex size-5 shrink-0 items-center justify-center">
        {opening ? <Loader2 className="size-3.5 animate-spin text-muted-foreground" /> : <ArtifactIcon type={classifyOpenTarget(row.file.name, "file")} className="size-5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[13px]", selected ? "font-medium text-foreground" : "text-foreground/90")}>{row.file.name}</span>
        {row.searchResult ? <span className="block truncate text-[10px] text-muted-foreground">{row.file.path}</span> : null}
      </span>
      {!row.searchResult && row.file.size_bytes !== null ? (
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
          {formatFileSize(row.file.size_bytes)}
        </span>
      ) : null}
    </button>
    </MemoryEntryMenu>
  );
}

function MemoryEntryMenu({ children, name, onOpen, onRefresh, pin }: { children: React.ReactNode; name: string; onOpen: () => void; onRefresh?: () => void; pin?: FilePin }) {
  return <FileEntryActions name={name} pin={pin} onOpen={pin ? onOpen : undefined} actions={[
    { label: t("storage.open"), onClick: onOpen },
    ...(onRefresh ? [{ label: t("storage.refresh_folder", { name }), onClick: onRefresh }] : []),
  ]}>{children}</FileEntryActions>;
}
